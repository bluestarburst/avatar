import test from 'node:test';
import assert from 'node:assert/strict';
import { Window } from 'happy-dom';
import { makeViewer } from '../scripts/review-viewer.mjs';

for (const compare of [false,true,'depths']) {
  test('review controls step, seek and wrap '+(compare==='depths'?'two distances':compare?'both captures together':'one capture'),()=>{
    const window=new Window({settings:{enableJavaScriptEvaluation:true}});
    const frames=label=>Array.from({length:96},(_,i)=>'data:image/webp;base64,'+label+i);
    const html=makeViewer({depths:compare==='depths',name:'wave',fps:24,seconds:2,after:frames('new'),before:compare?frames('old'):null,revision:'abc'});
    try {
      window.requestAnimationFrame=()=>1;
      window.document.write(html);
      const doc=window.document;
      if(compare==='depths') assert.deepEqual(Array.from(doc.querySelectorAll('figcaption'),el=>el.textContent),['Far · 60%','Home · 100%']);
      const check=i=>{
        const sources=Array.from(doc.querySelectorAll('img'),img=>img.getAttribute('src').split(',')[1]);
        assert.deepEqual(sources,compare?['old'+i,'new'+i]:['new'+i]);
        assert.ok(doc.querySelector('output').textContent.endsWith((i+1)+'/96'));
      };
      check(0);
      doc.querySelector('#prev').click();
      check(95);
      doc.querySelector('#next').click();
      check(0);
      doc.querySelectorAll('footer button')[2].click();
      check(42);
      assert.equal(doc.querySelector('#play').textContent,'Play');
      const slider=doc.querySelector('input');
      slider.value='31';
      slider.dispatchEvent(new window.Event('input'));
      check(31);
    } finally { window.close(); }
  });
}
