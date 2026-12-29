import test from 'node:test';
import assert from 'node:assert/strict';
import {Window} from 'happy-dom';
import {desktopViewer} from '../scripts/review-windows.mjs';

test('window replay seeks the native position, depth and stacking together',()=>{
  const window=new Window({settings:{enableJavaScriptEvaluation:true}});
  try {
    window.requestAnimationFrame=()=>1;
    window.matchMedia=()=>({matches:false});
    const trace=Array.from({length:5},(_,chapter)=>({
      chapter,rect:[0,0,960,1032],x:960,y:516,behind:chapter===4,motion:{kind:'there'}
    }));
    const frames=trace.map(({chapter})=>({image:'data:image/webp;base64,AA==',near:chapter===2?.6:1,wave:chapter===2}));
    window.document.write(desktopViewer(trace,frames));
    const doc=window.document, img=doc.querySelector('img');
    assert.equal(img.style.left,'50%');
    const buttons=doc.querySelectorAll('nav button');
    buttons[4].click();
    assert.equal(img.style.zIndex,'0');
    buttons[2].click();
    assert.equal(img.style.zIndex,'2');
    assert.match(doc.querySelector('#status').textContent,/60%.*Waving/);
    const slider=doc.querySelector('input');
    slider.value='0';
    slider.dispatchEvent(new window.Event('input'));
    assert.equal(doc.querySelector('#play').textContent,'Play');
    assert.equal(buttons[0].getAttribute('aria-pressed'),'true');
  } finally {window.close();}
});
