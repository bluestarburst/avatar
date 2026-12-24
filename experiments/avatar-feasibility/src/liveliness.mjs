/** Procedural liveliness for the VRM: natural blinks, eye darts, facial mood,
 * touch reactions, idle sleep, autonomous display scale and hair inertia.
 * Presentation only: it reads the canonical activity phase and local pointer
 * input, and never infers agent, approval or voice state. */

/** Deterministic PRNG for tests; production passes Math.random.
 * @param {number} seed */
export function seededRandom(seed){
  let state=seed>>>0;
  return ()=>{state=(state+0x6D2B79F5)>>>0;let t=state;t=Math.imul(t^(t>>>15),t|1);t^=t+Math.imul(t^(t>>>7),t|61);return((t^(t>>>14))>>>0)/4294967296;};
}

/** @param {number} x */
const smooth=x=>{const v=Math.max(0,Math.min(1,x));return v*v*(3-2*v);};
/** @param {number} current @param {number} target @param {number} delta @param {number} rate */
export const approach=(current,target,delta,rate)=>target+(current-target)*Math.exp(-Math.max(0,delta)*rate);

const CLOSE=.07,HOLD=.04,OPEN=.11,BLINK=CLOSE+HOLD+OPEN;

/** Irregular blinks every 2-6 s, sometimes doubled, instead of a fixed rhythm.
 * @param {()=>number} [random] */
export function createBlinker(random=Math.random){
  /** @type {number[]} */
  let starts=[];
  let next=1+random()*2;
  function schedule(/** @type {number} */ at){
    starts=[at];
    if(random()<.18)starts.push(at+BLINK+.08);
    next=starts[starts.length-1]+BLINK+2+random()*4;
  }
  return {
    /** @param {number} elapsed @returns {number} eyelid closure 0..1 */
    sample(elapsed){
      if(!Number.isFinite(elapsed))return 0;
      if(elapsed>=next)schedule(elapsed);
      for(const start of starts){
        const t=elapsed-start;
        if(t<0||t>=BLINK)continue;
        if(t<CLOSE)return smooth(t/CLOSE);
        if(t<CLOSE+HOLD)return 1;
        return 1-smooth((t-CLOSE-HOLD)/OPEN);
      }
      return 0;
    },
  };
}

/** Small, quick eye movements between short fixations, in degrees.
 * @param {()=>number} [random] */
export function createSaccades(random=Math.random){
  let from={yaw:0,pitch:0},to={yaw:0,pitch:0},movedAt=0,next=.5;
  return {
    /** @param {number} elapsed */
    sample(elapsed){
      if(!Number.isFinite(elapsed))return {yaw:0,pitch:0};
      if(elapsed>=next){
        const current=this.sample(next-1e-6);
        from=current;
        // Mostly glance back near centre, sometimes further away.
        const far=random()<.3;
        to={yaw:(random()*2-1)*(far?7:3),pitch:(random()*2-1)*(far?4:2)};
        movedAt=elapsed;next=elapsed+.4+random()*2;
      }
      const k=smooth((elapsed-movedAt)/.06);
      return {yaw:from.yaw+(to.yaw-from.yaw)*k,pitch:from.pitch+(to.pitch-from.pitch)*k};
    },
  };
}

export const EXPRESSIONS=Object.freeze(['happy','angry','sad','relaxed','surprised']);

/** VRM 0 has no preset for surprise, so exporters save it as a custom face such as VRoid's `Surprised`.
 * Give it the VRM 1 name everything here asks for. A face the model already has is left alone.
 * @template {{expressionName:string}} E
 * @param {{expressions:E[],getExpression(name:string):E|null,unregisterExpression(expression:E):void,registerExpression(expression:E):void}|undefined} manager */
export function adoptSurprise(manager){
  if(!manager||manager.getExpression('surprised'))return;
  const custom=manager.expressions.find(expression=>/^(surprised?|びっくり)$/i.test(expression.expressionName));
  if(!custom)return;
  manager.unregisterExpression(custom);custom.expressionName='surprised';manager.registerExpression(custom);
}

/** Resting facial mood for each canonical phase.
 * @param {string} phase @returns {Record<string,number>} */
export function phaseMood(phase){
  switch(phase){
    case 'thinking':return {relaxed:0,happy:0,surprised:0,sad:0,angry:0};
    case 'working':return {happy:.15};
    case 'approval':return {happy:.2,surprised:.2};
    case 'error':return {sad:.55};
    default:return {relaxed:.15,happy:.1};
  }
}

/** Timed reaction curves layered over the resting mood. */
const REACTIONS=Object.freeze({
  cross:[{name:'angry',weight:.9,attack:.1,hold:1.3,release:.6}],
  concern:[{name:'sad',weight:.48,attack:.24,hold:1.25,release:.6}],
  curious:[{name:'surprised',weight:.34,attack:.14,hold:.5,release:.38}],
  warm:[{name:'relaxed',weight:.64,attack:.25,hold:1,release:.5}],
  delight:[{name:'happy',weight:.85,attack:.16,hold:1.1,release:.55}],
  pat:[{name:'happy',weight:1,attack:.12,hold:1.3,release:.5}],
  poke:[{name:'surprised',weight:.9,attack:.05,hold:.25,release:.25},{name:'happy',weight:.6,delay:.4,attack:.2,hold:.8,release:.5}],
  pester:[{name:'angry',weight:.7,attack:.08,hold:1.2,release:.6}],
  wake:[{name:'surprised',weight:.7,attack:.06,hold:.35,release:.3},{name:'happy',weight:.7,delay:.5,attack:.2,hold:1.2,release:.6}],
  land:[{name:'happy',weight:.5,attack:.1,hold:.5,release:.4}],
  fall:[{name:'surprised',weight:.95,attack:.05,hold:1,release:.4}],
  cheer:[{name:'happy',weight:1,attack:.1,hold:1.2,release:.6}],
});
/** @typedef {keyof typeof REACTIONS} Reaction */

/** Blend resting mood, sleep, drag and reactions into eased expression weights. */
export function createExpressionMixer(){
  /** @type {Array<{name:string;weight:number;attack:number;hold:number;release:number;start:number}>} */
  let active=[];
  /** @type {Record<string,number>} */
  const current=Object.fromEntries(EXPRESSIONS.map(name=>[name,0]));
  return {
    /** @param {Reaction} kind @param {number} elapsed */
    react(kind,elapsed){
      const curves=REACTIONS[kind];if(!curves)throw new Error('Unsupported avatar reaction.');
      const replaced=new Set(curves.map(c=>c.name));
      active=active.filter(a=>!replaced.has(a.name));
      for(const c of curves)active.push({name:c.name,weight:c.weight,attack:c.attack,hold:c.hold,release:c.release,start:elapsed+('delay' in c?Number(c.delay):0)});
    },
    /** @param {string} phase @param {number} elapsed @param {number} delta @param {{sleeping?:boolean;dragging?:boolean}} [state] */
    sample(phase,elapsed,delta,state={}){
      /** @type {Record<string,number>} */
      const target=Object.fromEntries(EXPRESSIONS.map(name=>[name,0]));
      Object.assign(target,state.sleeping?{relaxed:.6}:phaseMood(phase));
      if(state.dragging){target.surprised=Math.max(target.surprised,.35);target.happy=Math.max(target.happy,.35);}
      active=active.filter(a=>elapsed<a.start+a.attack+a.hold+a.release);
      for(const a of active){
        const t=elapsed-a.start;if(t<0)continue;
        const w=a.weight*(t<a.attack?smooth(t/a.attack):t<a.attack+a.hold?1:1-smooth((t-a.attack-a.hold)/a.release));
        target[a.name]=Math.max(target[a.name]??0,w);
      }
      // A strong reaction suppresses the competing resting mood.
      const peak=Math.max(...EXPRESSIONS.map(n=>target[n]));
      for(const name of EXPRESSIONS){if(target[name]<peak)target[name]*=1-.6*Math.max(0,peak-.5)*2;current[name]=approach(current[name],target[name],delta,10);}
      return {...current};
    },
    reset(){active=[];for(const name of EXPRESSIONS)current[name]=0;},
  };
}

/** Separate taps on the head (pat) from the body (poke); repeated pokes annoy.
 * @param {{x:number;y:number}|null} point @param {{x:number;y:number;width:number;height:number}|undefined} head
 * @param {number[]} recentPokes @param {number} elapsed @returns {Reaction} */
export function classifyTouch(point,head,recentPokes,elapsed){
  if(point&&head&&point.x>=head.x&&point.x<=head.x+head.width&&point.y>=head.y-head.height*.35&&point.y<=head.y+head.height)return 'pat';
  return recentPokes.filter(at=>elapsed-at<2).length>=3?'pester':'poke';
}

/** Sleep after a quiet period while nothing is happening; any pointer movement wakes.
 * @param {number} [sleepAfter] seconds */
export function createIdleTracker(sleepAfter=240){
  let lastActivity=0;let last=/** @type {{x:number;y:number}|null} */(null);let sleeping=false;
  return {
    /** Record pointer samples; movement over 3 px counts as activity.
     * @param {{x:number;y:number}|null} point @param {number} elapsed */
    observe(point,elapsed){
      if(point&&(!last||Math.hypot(point.x-last.x,point.y-last.y)>3))lastActivity=elapsed;
      if(point)last=point;
    },
    /** @param {number} elapsed */
    activity(elapsed){lastActivity=elapsed;},
    /** @param {string} phase @param {number} elapsed @returns {{sleeping:boolean;woke:boolean}} */
    update(phase,elapsed){
      if(phase!=='idle')lastActivity=elapsed;
      const next=elapsed-lastActivity>=sleepAfter;
      const woke=sleeping&&!next;sleeping=next;
      return {sleeping,woke};
    },
    get sleeping(){return sleeping;},
    reset(/** @type {number} */ elapsed){lastActivity=elapsed;sleeping=false;last=null;},
  };
}

/** Autonomous size multiplier over the person's chosen scale: lean in when a
 * decision is needed or the pointer is on it, settle back while thinking.
 * @param {string} phase @param {{sleeping?:boolean;attention?:boolean;dragging?:boolean;moving?:boolean;speaking?:boolean}} [state] */
export function autonomousScaleTarget(phase,state={}){
  if(state.moving)return 1;
  if(state.dragging)return 1.04;
  if(state.sleeping)return .97;
  if(phase==='approval')return 1.12;
  if(state.speaking)return 1.08;
  if(phase==='error')return 1.05;
  if(state.attention)return 1.06;
  if(phase==='thinking'||phase==='working')return .96;
  return 1;
}

/** Turn panel movement (logical px) into a decaying inertial push for spring
 * bones, so hair and clothing swing when the overlay moves across the screen. */
export function createPanelInertia(){
  let last=/** @type {{x:number;y:number;at:number}|null} */(null);
  let vx=0,vy=0,push={x:0,y:0};
  return {
    /** @param {{x:number;y:number}} position @param {number} elapsed */
    observe(position,elapsed){
      if(![position.x,position.y,elapsed].every(Number.isFinite))return;
      if(last&&elapsed>last.at){
        const dt=Math.max(elapsed-last.at,1/120);
        const nx=(position.x-last.x)/dt,ny=(position.y-last.y)/dt;
        // Large jumps are re-anchors (display change, restore), not motion.
        if(Math.hypot(position.x-last.x,position.y-last.y)<400){vx=nx;vy=ny;}
      }
      last={x:position.x,y:position.y,at:elapsed};
    },
    /** @param {number} delta @returns {{x:number;y:number}} screen-space push, -1..1 */
    sample(delta){
      const clamp=(/** @type {number} */ v)=>Math.max(-1,Math.min(1,v));
      // Inertia opposes motion: moving right swings hair left.
      push={x:approach(push.x,clamp(-vx/1200),delta,14),y:approach(push.y,clamp(-vy/1200),delta,14)};
      vx=approach(vx,0,delta,6);vy=approach(vy,0,delta,6);
      return push;
    },
    /** How fast it is being carried, in CSS pixels a second. */
    velocity:()=>({x:vx,y:vy}),
    reset(){last=null;vx=vy=0;push={x:0,y:0};},
  };
}

/** Occasional unprompted turns so it looks around while idle.
 * @param {()=>number} [random] */
export function createLookAround(random=Math.random){
  let target=0,next=6+random()*8,until=0;
  return {
    /** @param {number} elapsed @param {boolean} enabled @returns {number} body yaw, radians */
    sample(elapsed,enabled){
      if(!enabled){next=Math.max(next,elapsed+4);target=0;return 0;}
      if(elapsed>=next){target=(random()<.5?-1:1)*(.15+random()*.2);until=elapsed+1.5+random()*2.5;next=until+8+random()*14;}
      if(elapsed>=until)target=0;
      return target;
    },
  };
}

/** How eager it is to move on its own, 0 (stay put) to 1, from the canonical phase.
 * @param {string} phase @param {{sleeping?:boolean;dragging?:boolean;reducedMotion?:boolean;speaking?:boolean}} [state] */
export function autonomyEnergy(phase,state={}){
  if(state.reducedMotion||state.sleeping||state.dragging||state.speaking)return 0;
  return phase==='idle'?1:phase==='thinking'?.5:phase==='working'?.3:0;
}

/** A finished run (working or thinking back to idle) earns a small celebration.
 * @param {string} previous @param {string} next */
export function finishedRun(previous,next){
  return (previous==='working'||previous==='thinking')&&next==='idle';
}

export const VISEMES=Object.freeze(['aa','ih','ou','ee','oh']);
const VOWEL_WEIGHTS=[['aa',.45],['oh',.2],['ee',.15],['ih',.12],['ou',.08]];

/** Mouth shapes from speech loudness: each syllable onset picks a vowel, and
 * its opening follows the loudness.
 * @param {()=>number} [random] */
export function createMouth(random=Math.random){
  /** @type {Record<string,number>} */
  const current=Object.fromEntries(VISEMES.map(v=>[v,0]));
  let vowel='aa',open=false;
  return {
    /** @param {number} level 0..1 @param {number} delta @returns {Record<string,number>} */
    sample(level,delta){
      const value=Number.isFinite(level)?Math.max(0,Math.min(1,level)):0;
      if(!open&&value>.3){
        open=true;let roll=random();
        for(const [name,weight] of VOWEL_WEIGHTS){roll-=Number(weight);if(roll<=0){vowel=String(name);break;}}
      }else if(open&&value<.18)open=false;
      for(const name of VISEMES)current[name]=approach(current[name],name===vowel?value*.9:0,delta,28);
      return {...current};
    },
    reset(){for(const name of VISEMES)current[name]=0;open=false;},
  };
}

/** Plays lip-sync cues: live loudness, or a precomputed envelope on its own clock. */
export function createSpeechTrack(){
  /** @type {{frames:number[];rate:number;start:number}|null} */
  let envelope=null;let live=0,liveAt=-Infinity,lastSound=-Infinity;
  return {
    /** @param {unknown} cue @param {number} elapsed */
    cue(cue,elapsed){
      if(!cue||typeof cue!=='object')return;
      const value=/** @type {{stop?:unknown;level?:unknown;envelope?:unknown;rate?:unknown}} */(cue);
      if(value.stop===true){envelope=null;live=0;lastSound=liveAt=-Infinity;return;}
      if(typeof value.level==='number'&&Number.isFinite(value.level)){live=Math.max(0,Math.min(1,value.level));liveAt=elapsed;return;}
      if(Array.isArray(value.envelope)&&typeof value.rate==='number'&&value.rate>0&&value.rate<=240&&value.envelope.length<=240*600)
        envelope={frames:value.envelope.map(v=>Number.isFinite(v)?Math.max(0,Math.min(1,Number(v))):0),rate:value.rate,start:elapsed};
    },
    /** @param {number} elapsed @returns {number} loudness now */
    level(elapsed){
      let level=elapsed-liveAt<.25?live:0;
      if(envelope){const position=(elapsed-envelope.start)*envelope.rate;
        const frame=Math.floor(position);
        if(frame>=envelope.frames.length)envelope=null;
        else if(frame>=0){
          const a=envelope.frames[frame],b=envelope.frames[frame+1]??0;
          level=Math.max(level,envelope.rate>=20?a+(b-a)*(position-frame):a);
        }}
      if(level>.05)lastSound=elapsed;
      return level;
    },
    /** Speaking includes the short pauses between words. @param {number} elapsed */
    speaking(elapsed){return elapsed-lastSound<.6;},
    reset(){envelope=null;live=0;liveAt=lastSound=-Infinity;},
  };
}
