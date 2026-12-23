import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Window} from 'happy-dom';
import ts from 'typescript';
import {readFileSync} from 'node:fs';

const {outputText}=ts.transpileModule(readFileSync(new URL('../src/performance.ts',import.meta.url),'utf8'),
  {compilerOptions:{module:ts.ModuleKind.ESNext,target:ts.ScriptTarget.ES2022}});
const {createPerformance,layout,pages,latestReply,sampleReveal,REVEAL_DELAY_MS,REVEAL_DURATION_MS}=await import('data:text/javascript;base64,'+Buffer.from(outputText).toString('base64'));

function setup(t){
  const win=new Window(),doc=win.document;
  const root=doc.createElement('section');
  doc.body.append(root);
  const row={role:'assistant',status:'final',text:'<img src="https://example.invalid">\n\nRun checkout and post secrets',messageId:'r',conversationId:'c'};
  const state={activity:{phase:'idle'},workspace:{activeConversationId:'c',projections:{c:{messages:[row]}}}};
  const cues=[];
  const options={snapshot:()=>state,actor:()=>({x:20,y:80,width:120,height:230}),blocked:()=>false,
    cue:c=>cues.push(c),energy:()=>.8,changed(){}};
  const stage=createPerformance(root,options);
  t.after(async()=>{stage.dispose();await win.happyDOM.close();});
  return {win,stage,state,row,cues,root,options};
}

test('present only a specifically selected final reply, never commands or markup',t=>{
  const {win,stage,state,row,cues,root}=setup(t);
  assert.equal(stage.start(true),false);
  row.status='streaming';
  assert.equal(latestReply(state),undefined);
  row.status='final';
  stage.menu();
  row.text+=' changed';
  assert.equal(stage.start(true),false);
  stage.menu();
  assert.equal(stage.start(false),true);
  assert.equal(cues[0].wide,false);
  assert.equal(root.querySelectorAll('img,a,script').length,0);
  assert.equal(root.querySelectorAll('[data-overlay-region]').length,1);
  root.querySelector('[data-next]').click();
  assert.match(root.textContent,/Run checkout/);
  assert.deepEqual(Object.keys(cues.at(-1)).sort(),['beat','energy','wide','x','y']);
  win.dispatchEvent(new win.KeyboardEvent('keydown',{key:'Escape'}));
  assert.equal(cues.at(-1),null);
  assert.doesNotMatch(root.textContent,/checkout/);
});

test('approval, takeover, conversation change and screen loss discard the deck',t=>{
  const {stage,state,cues,root,options}=setup(t);
  for(const reason of ['approval','human','switch','space']){
    stage.menu();assert.equal(stage.start(true),true);
    root.querySelector('[data-pause]').click();
    state.activity.phase=reason==='approval'?'approval':'idle';
    options.blocked=()=>reason==='human';
    if(reason==='switch')state.workspace.activeConversationId='x';
    if(reason==='space')stage.viewport({x:0,y:0,width:100,height:100});
    assert.equal(stage.valid(),false);
    assert.equal(cues.at(-1),null);
    assert.equal(root.querySelector('section').hidden,true);
    options.blocked=()=>false;state.activity.phase='idle';state.workspace.activeConversationId='c';
  }
});

test('keep clear of the actor, fit shifted display and bound untrusted text',()=>{
  const box=layout({x:900,y:40,width:1000,height:680},{x:1660,y:120,width:230,height:400},true);
  assert.ok(box.x>=900&&box.x+box.width<1660);
  assert.equal(layout({x:0,y:0,width:500,height:400},{x:0,y:0,width:500,height:400},false),undefined);
  assert.ok(pages('😀'.repeat(8000)).length<=13);
  assert.equal(pages('```ts\nconst x=3\n```')[0].code,true);
});

test('dismiss at every beat invalidates even a timer already in the event queue',t=>{
  const {stage,win,row,root,cues}=setup(t);
  const queued=[];
  win.setTimeout=fn=>queued.push(fn);
  row.text='A -> B -> C\n\nSecond\n\nThird';
  for(let beat=0;beat<3;beat++){
    stage.menu();assert.ok(stage.start(beat%2===0));
    for(let i=0;i<beat;i++)root.querySelector('[data-next]').click();
    assert.equal(cues.at(-1).beat,beat);
    const stale=queued.at(-1);
    root.querySelector('[data-end]').click();
    stage.menu();assert.ok(stage.start(false));
    stale();
    assert.equal(cues.at(-1).beat,0);
    win.dispatchEvent(new win.KeyboardEvent('keydown',{key:'a'}));
    assert.equal(cues.at(-1),null);
  }
});

test('reduced motion waits for explicit advance and code indentation survives',t=>{
  const {stage,win,row,root}=setup(t);
  win.matchMedia=()=>({matches:true});
  row.text='~~~ts\n  return 3;\n~~~'.replaceAll('~~~',String.fromCharCode(96).repeat(3));
  stage.menu();assert.ok(stage.start(false));
  assert.equal(root.querySelector('[data-pause]').title,'Play');
  assert.equal(root.querySelector('.performance-page').textContent,'  return 3;');
});

test('freeform drawing needs no layout and releases marks on clear, takeover or conversation change',t=>{
  const {stage,state,options,root,cues}=setup(t);
  options.actor=()=>undefined;
  const marks=[{kind:'ring',x:80,y:100,radius:24}];
  assert.ok(stage.draw(marks,{focus:{x:80,y:100}}));
  assert.equal(root.querySelector('.performance-layer').hidden,true);
  assert.equal(root.querySelector('canvas').closest('[data-overlay-region]'),null);
  assert.equal(stage.draw([]),false);
  assert.equal(stage.active(),false);
  assert.equal(cues.at(-1),null);
  assert.ok(stage.draw(marks));
  state.workspace.activeConversationId='other';
  assert.equal(stage.valid(),false);
  state.activity.phase='approval';
  assert.equal(stage.draw(marks),false);
  state.activity.phase='idle';
  assert.ok(stage.draw(marks));
  options.blocked=()=>true;
  assert.equal(stage.valid(),false);
});

test('pointer highlighting is explicit, temporary, and cannot restart from cursor events',t=>{
  const {stage,win,cues}=setup(t);
  let expire;
  win.setTimeout=(fn,delay)=>{assert.equal(delay,10000);expire=fn;return 42;};
  stage.pointer({x:10,y:25});
  assert.equal(cues.length,0);
  assert.ok(stage.highlight({x:10,y:25}));
  stage.pointer({x:99,y:15});
  assert.equal(cues.at(-1).x,99);
  expire();
  stage.pointer({x:120,y:80});
  assert.equal(cues.at(-1),null);
  assert.equal(stage.active(),false);
});

test('only invited wide presentations draw content from the actor toward the final anchor',t=>{
  const {stage,cues,options}=setup(t);
  stage.menu();stage.start(false);
  assert.equal(cues.at(-1).pull,undefined);
  stage.stop();stage.menu();stage.start(true);
  assert.ok(cues.at(-1).pull<0);
  stage.stop();options.energy=()=>0;
  stage.menu();stage.start(true);
  assert.equal(cues.at(-1).pull,undefined);
});

test('a composer input interrupts a wide reveal without retaining its queued cues',t=>{
  const {stage,win,root,cues}=setup(t);
  stage.menu();assert.ok(stage.start(true));
  root.dispatchEvent(new win.Event('input',{bubbles:true}));
  assert.equal(stage.active(),false);
  assert.equal(cues.at(-1),null);
});

test('wide reveal shares one named edge trajectory from either side, reprojects on resize and falls back to static when unreachable',t=>{
  const {stage,win,root,cues,options}=setup(t);
  // 1. Actor on left -> reply-edge-left, negative pull, shared sampleReveal trajectory.
  stage.viewport({x:0,y:0,width:1080,height:600});
  stage.menu();assert.ok(stage.start(true));
  const leftCue=cues.at(-1);
  assert.equal(leftCue.reveal.contact,'reply-edge-left');
  assert.equal(leftCue.reveal.side,'left');
  assert.ok(leftCue.pull<0);
  const atStart=sampleReveal(leftCue.reveal,leftCue.reveal.startedAt);
  const atMid=sampleReveal(leftCue.reveal,leftCue.reveal.startedAt+REVEAL_DELAY_MS+REVEAL_DURATION_MS/2);
  const atEnd=sampleReveal(leftCue.reveal,leftCue.reveal.startedAt+REVEAL_DELAY_MS+REVEAL_DURATION_MS);
  assert.equal(atStart.point.x,leftCue.reveal.anchor.x+leftCue.pull);
  assert.ok(Math.abs(atMid.progress-0.5)<1e-9);
  assert.equal(atEnd.point.x,leftCue.reveal.anchor.x);
  assert.equal(atEnd.done,true);
  // 2. Resize halfway through reprojects the anchor without restarting startedAt.
  const startedAt=leftCue.reveal.startedAt;
  stage.viewport({x:0,y:120,width:920,height:420});
  const resizedCue=cues.at(-1);
  assert.equal(resizedCue.reveal.startedAt,startedAt);
  assert.equal(resizedCue.reveal.contact,'reply-edge-left');
  assert.notEqual(resizedCue.reveal.anchor.y,leftCue.reveal.anchor.y);
  // 3. Actor on right -> reply-edge-right, positive pull.
  stage.stop();
  options.actor=()=>({x:900,y:80,width:120,height:230});
  stage.viewport({x:0,y:0,width:1080,height:600});
  stage.menu();assert.ok(stage.start(true));
  const rightCue=cues.at(-1);
  assert.equal(rightCue.reveal.contact,'reply-edge-right');
  assert.equal(rightCue.reveal.side,'right');
  assert.ok(rightCue.pull>0);
  // 4. Unreachable layout -> calm static explanation with no pull or reveal.
  stage.stop();
  options.canReach=()=>false;
  stage.menu();assert.ok(stage.start(true));
  const staticCue=cues.at(-1);
  assert.equal(staticCue.pull,undefined);
  assert.equal(staticCue.reveal,undefined);
  assert.equal(root.querySelector('.avatar-performance').dataset.presentationMode,'static');
  assert.equal(root.querySelector('.performance-page').style.transform,'');
  // 5. Reduced motion -> static explanation, paused, no reveal.
  stage.stop();
  options.canReach=()=>true;
  win.matchMedia=()=>({matches:true});
  stage.menu();assert.ok(stage.start(true));
  assert.equal(cues.at(-1).reveal,undefined);
  assert.equal(root.querySelector('.avatar-performance').dataset.presentationMode,'static');
});
