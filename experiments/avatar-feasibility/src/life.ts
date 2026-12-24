import type {PersonalityStyle} from './personality.js';

export type SceneAction='peek'|'hang'|'pull';
export type Observation='moved'|'resized'|'lost';
type Interest='read'|'think'|'phone'|'sip';
const clamp=(n:number)=>Math.max(0,Math.min(1,n));
const smooth=(n:number)=>clamp(n)**2*(3-2*clamp(n));

// Per active character only. No application identifiers, content or user text.
export function createLife(random=Math.random){
  let interest:Interest|undefined, last='', until=0, attention=0, patience=0;
  let expectation:'answer'|'return'|undefined, deadline=0, lastAt=0, nextNotice=0;
  let nextInvestigation=0, affect=0, observed:Observation|undefined;
  function advance(now:number){
    const dt=Math.max(0,now-lastAt);
    lastAt=now;
    affect*=Math.exp(-dt/70);
    attention*=Math.exp(-dt/35);
    patience*=Math.exp(-dt/150);
    if(now>=deadline)expectation=undefined;
    if(now>=until)interest=undefined;
  }
  return {
    reset(){
      interest=expectation=observed=undefined;
      last='';until=attention=patience=deadline=lastAt=nextNotice=nextInvestigation=affect=0;
    },
    event(kind:'working'|'result'|'error'|'touch'|'stop'|Observation,now:number){
      advance(now);
      if(kind==='stop'){
        patience=1;attention=0;observed=expectation=interest=undefined;
        nextNotice=now+60;return;
      }
      if(kind==='working'){expectation='answer';deadline=now+180;return;}
      if(kind==='result'||kind==='error'){
        affect=kind==='error'?-.8:Math.min(1,affect+(expectation==='answer' ? .5 : .18));
        expectation='return';deadline=now+90;
        return;
      }
      if(kind==='touch'){attention=1;affect=Math.min(1,affect+.12);patience*=.5;return;}
      if(now<nextNotice)return;
      observed=kind;nextNotice=now+8;
      attention=.65;
      if(kind==='lost')affect=Math.min(affect,-.35);
    },
    /** Something said stirred her, for better or worse. */
    stir(by:number,now:number){advance(now);affect=Math.max(-1,Math.min(1,affect+by));attention=1;},
    // Sample only on actual idle opportunities, never draw randomness per frame.
    choose(suggestion:string,style:PersonalityStyle,now:number){
      advance(now);
      if(patience>.4 && random()<patience)return null;
      if(!interest){
        interest=style.movementEnergy>.72?'phone':style.expressiveness>.6?'think':'read';
        if(random()<.18)interest='sip';
        until=now+240;
      }
      const preferred=affect<-.2?'think':interest;
      const choice=preferred!==last && random()<.45+attention*.35?preferred:suggestion;
      if(choice===last)return null;
      last=choice;
      if(expectation==='return')expectation=undefined;
      return choice;
    },
    notice(now:number,style:PersonalityStyle){
      advance(now);
      const event=observed;observed=undefined;
      if(!event || patience>.4 || attention<.55 || style.gestureFrequency<=0)return;
      if(event==='lost')return 'think';
      if(style.expressiveness>.7 && style.movementEnergy>.65 && now>=nextInvestigation){
        nextInvestigation=now+60;
        return 'investigate';
      }
      return 'nod';
    },
    state(now:number){advance(now);return {interest,expectation,affect,attention,patience};}
  };
}

export function framing(action:SceneAction,seconds:number){
  const duration=action==='pull'?1.45:4.5;
  const weight=smooth(seconds/.52)*smooth((duration-seconds)/.6);
  const swing=Math.sin(seconds*3.1)*weight;
  const draw=smooth((seconds-.36)/.68);
  return {weight,done:seconds>=duration,
    shift:action==='peek'?-.34*weight:action==='hang' ? .035*swing : action==='pull' ? (.08-.16*draw)*weight : 0,
    lean:action==='peek' ? .28*weight : action==='hang' ? .09*swing : action==='pull' ? -.14*weight : 0,
    grip:action==='hang'||action==='pull',draw};
}
