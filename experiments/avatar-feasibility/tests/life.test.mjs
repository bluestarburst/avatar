import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import ts from 'typescript';
import {seededRandom} from '../src/liveliness.mjs';

async function local(name){
  const {outputText}=ts.transpileModule(readFileSync(new URL('../src/'+name+'.ts',import.meta.url),'utf8'),
    {compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}});
  return import('data:text/javascript;base64,'+Buffer.from(outputText).toString('base64'));
}
const {createLife,framing}=await local('life');
const {createBodyDirector,createBudget,createActivityMemory,createSupportTracker}=await local('embodiment');
const {createFlourishes}=await import('../src/motionScript.mjs');
const calm={movementEnergy:.3,gestureFrequency:.3,expressiveness:.3};
const bold={movementEnergy:.95,gestureFrequency:.95,expressiveness:.95};

test('read, interrupt, notice, yield to typing, recover, then resume the same unfinished beat',()=>{
  const life=createLife(()=>.25), memory=createActivityMemory(), support=createSupportTracker();
  const name=life.choose('sip',calm,0);
  assert.equal(name,'read');
  support.observe({x:0,y:40,width:600,height:300},0);
  life.event('working',2);
  memory.pause(2,{name,until:17},2);
  life.event('result',36);
  assert.equal(life.state(36).expectation,'return');
  assert.ok(life.state(36).affect>0);
  memory.pause(37,null,0);
  assert.equal(memory.resume(37.2),undefined);
  support.observe(null,38);
  assert.ok(support.lean(38.15)>0);
  assert.deepEqual(memory.resume(80),{name:'read',offset:2,until:95});
  assert.equal(life.state(100).interest,'read');
  assert.equal(life.state(127).expectation,undefined);
  assert.equal(life.state(241).interest,undefined);
  assert.ok(life.state(250).affect<.05);
  life.event('error',251);
  assert.ok(life.state(252).affect<0);
  life.reset();
  assert.equal(life.state(253).affect,0);
});

test('contrasting personalities replay predictably and notice events without repeated interruption',()=>{
  function session(style){
    const life=createLife(seededRandom(233));
    const names=[];
    for(let i=0;i<30;i++){
      const pick=life.choose(i%2?'sip':'think',style,i*60);
      if(pick){assert.notEqual(pick,names.at(-1)); names.push(pick);}
    }
    return names;
  }
  assert.deepEqual(session(calm),session(calm));
  assert.notDeepEqual(session(calm),session(bold));
  for(const style of [calm,bold]){
    const life=createLife(()=>0);
    life.event('moved',1);
    assert.equal(life.notice(1,style),style===bold?'investigate':'nod');
    life.event('resized',3);
    assert.equal(life.notice(3,style),undefined);
    life.event('lost',14);
    assert.equal(life.notice(14,style),'think');
    life.event('stop',15);
    life.event('moved',20);
    assert.equal(life.notice(20,style),undefined);
    assert.equal(life.choose('sip',style,20),null);
  }
});

test('framing is bounded, starts at rest and releases after pull or edge contact',()=>{
  for(const action of ['close','hang','pull','peek']){
    assert.equal(framing(action,0).weight,0);
    assert.ok(framing(action,.7).weight>.9);
    assert.equal(framing(action,5).weight,0);
    assert.equal(framing(action,5).done,true);
  }
  assert.ok(framing('close',1).zoom>2);
  assert.ok(framing('pull',.4).shift>0);
  assert.ok(framing('pull',1).shift<0);
});

test('measure director frame cost and bound history during a seeded local session',t=>{
  const life=createLife(seededRandom(987)), director=createBodyDirector(seededRandom(21),createBudget());
  const times=[];
  const cpu=process.cpuUsage(), heap=process.memoryUsage().heapUsed;
  for(let i=0;i<3600;i++){
    const now=i/60;
    const start=performance.now();
    if(i%1200===0)life.choose('sip',bold,now);
    life.state(now);
    director.step({now,clockMs:now*1000,style:bold,supported:true,blocked:false,busy:false,guide:false,card:false});
    times.push(performance.now()-start);
  }
  const used=process.cpuUsage(cpu);
  const heapDelta=process.memoryUsage().heapUsed-heap;
  times.sort((a,b)=>a-b);
  assert.ok(director.history().length<=12);
  t.diagnostic(JSON.stringify({frames:times.length,p95ms:times[3420],cpuMs:(used.user+used.system)/1000,heapDelta}));
});

test('a second window change earns a nod instead of another investigation',()=>{
  const life=createLife();
  const style={expressiveness:.9,movementEnergy:.9,gestureFrequency:.9};
  for(const [now,expected] of [[1,'investigate'],[3,undefined],[10,'nod'],[52,'nod'],[61,'investigate']]){
    life.event('moved',now);
    assert.equal(life.notice(now,style),expected);
  }
});

test('P2.V 60-minute deterministic work session enforces zero typing interruptions, zero missed quiet cues, no back-to-back repeats and 60s investigation limit',t=>{
  function runSession(label,style){
    const life=createLife(seededRandom(1337));
    const budget=createBudget();
    const body=createBodyDirector(seededRandom(7331),budget);
    const memory=createActivityMemory();
    const flourishes=createFlourishes(seededRandom(4242));
    let typingUntil=0,quietUntil=0,workingUntil=0,flourish=null,response=null,lastAmbient=null;
    let typingInterruptions=0,missedQuietCues=0,nods=0,investigations=0,backToBackRepeats=0;
    const investigationTimes=[],ambientCounts={};
    for(let tick=0;tick<36000;tick++){
      const now=tick/10;
      if(tick%450===50)typingUntil=now+12;
      if(tick%6000===3000){quietUntil=now+30;life.event('stop',now);memory.reset();body.stop(now);flourish=null;response=null;}
      if(tick%1800===900){workingUntil=now+6;life.event('working',now);}
      if(tick%1800===960){life.event('result',now);body.finish(now);}
      const windowEvent=tick%150===75?(tick%300===75?'moved':'resized'):null;
      const isWorking=now<workingUntil,isTyping=now<typingUntil,isQuiet=now<quietUntil;
      if(windowEvent&&!isWorking&&!isQuiet&&!isTyping&&!response&&!budget.constrained){
        life.event(windowEvent,now);
        const reaction=life.notice(now,style);
        if(reaction){
          response={name:reaction,until:now+(reaction==='investigate'?3.2:1.6)};
          if(reaction==='nod')nods++;
          else if(reaction==='investigate'){investigations++;investigationTimes.push(now);}
        }
      }
      if(response&&now>=response.until)response=null;
      const beat=body.step({now,clockMs:now*1000,style,supported:true,blocked:isTyping||isQuiet,busy:isWorking||Boolean(response),guide:false,card:false});
      if(isQuiet){
        memory.reset();flourish=null;response=null;
        if(beat.intent!=='rest'||beat.layers.length>0)missedQuietCues++;
      }else if(isTyping||isWorking||response){
        if(flourish){memory.pause(now,flourish,1.5);flourish=null;}else memory.pause(now,null,0);
        if(isTyping&&(beat.intent!=='rest'||beat.layers.length>0||response))typingInterruptions++;
      }else{
        if(flourish&&now>=flourish.until)flourish=null;
        const resumed=!flourish&&memory.resume(now);
        if(resumed)flourish=resumed;
        if(!flourish&&!memory.waiting){
          const suggestion=flourishes.pick(now,{seated:true,expressive:style.expressiveness>.8&&style.movementEnergy>.7,energy:Math.min(1,2*style.gestureFrequency),sleepy:false});
          const pick=suggestion?life.choose(suggestion,style,now):null;
          if(pick){
            if(pick===lastAmbient)backToBackRepeats++;
            lastAmbient=pick;ambientCounts[pick]=(ambientCounts[pick]??0)+1;
            flourish={name:pick,until:now+8};
          }
        }
      }
    }
    let minInvestigationSpacingSec=null;
    for(let i=1;i<investigationTimes.length;i++){
      const gap=Math.round((investigationTimes[i]-investigationTimes[i-1])*10)/10;
      if(minInvestigationSpacingSec===null||gap<minInvestigationSpacingSec)minInvestigationSpacingSec=gap;
    }
    return {label,typingInterruptions,missedQuietCues,backToBackRepeats,nods,investigations,minInvestigationSpacingSec,ambientCounts};
  }
  const defaultRun=runSession('default',{movementEnergy:.5,gestureFrequency:.5,expressiveness:.6});
  const expressiveRun=runSession('expressive',{movementEnergy:.9,gestureFrequency:.9,expressiveness:.95});
  t.diagnostic(JSON.stringify({defaultRun,expressiveRun}));
  for(const r of [defaultRun,expressiveRun]){
    assert.equal(r.typingInterruptions,0,r.label+' must never interrupt typing');
    assert.equal(r.missedQuietCues,0,r.label+' must never miss a quiet cue');
    assert.equal(r.backToBackRepeats,0,r.label+' must not repeat ambient clips back-to-back');
    if(r.minInvestigationSpacingSec!==null)assert.ok(r.minInvestigationSpacingSec>=60,r.label+' must respect 60s investigation cooldown');
  }
  assert.equal(defaultRun.investigations,0,'default Mind personality prefers subtle nods (A) over investigations (B)');
  assert.ok(defaultRun.nods>0&&expressiveRun.nods>expressiveRun.investigations);
});
