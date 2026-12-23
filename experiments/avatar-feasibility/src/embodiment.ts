import type { PersonalityStyle } from './personality.js';

type Point = { x: number; y: number };
type Rect = Point & { width: number; height: number };
type Vec = Point & { z: number };
export type Anchor = {
  id: 'ledge' | 'card' | 'guidance';
  position: Vec;
  normal: Vec;
  velocity: Vec;
  extent: number;
  time: number;
};

// Only local presentation coordinates enter here. Never accept an executable action.
export function trackAnchor(id: Anchor['id'], position: Vec, extent: number, time: number, prior?: Anchor): Anchor | undefined {
  const { x, y, z } = position;
  if (![x,y,z,extent,time].every(Number.isFinite) || extent < 0) return;
  const dt = prior ? time - prior.time : 0;
  const recent = prior?.id === id && dt > 0 && dt < .25;
  const velocity = recent ? {
    x: (x - prior.position.x) / dt, y: (y - prior.position.y) / dt, z: (z - prior.position.z) / dt,
  } : {x:0,y:0,z:0};
  return {id, position:{x,y,z}, extent, time, velocity,
    normal: id === 'ledge' ? {x:0,y:1,z:0} : {x:0,y:0,z:1}};
}

// Keep the same point along a ledge during a hold, even if the shoulders sway.
export function ledgeContact(rect: Rect | null, shoulderX: number, offset: number, fraction?: number) {
  if (!rect || ![rect.x,rect.y,rect.width,rect.height,shoulderX,offset].every(Number.isFinite)
      || rect.width <= 0 || rect.height <= 0 || shoulderX < rect.x || shoulderX > rect.x + rect.width) return null;
  const along = unit(fraction ?? (shoulderX + offset - rect.x)/rect.width);
  return {x: rect.x + along*rect.width, y:rect.y, fraction:along};
}

const unit = (v: number) => Number.isFinite(v) ? Math.min(1, Math.max(0,v)) : 0;

// The desktop overlay owns the clock for desktop and chat. Charge optional
// decisions once across consumers of that clock, independent of profile count,
// and ensure only the single active surface owner plans or claims intervals.
export function createBudget() {
  let next = -Infinity, pressure = 0, last = -Infinity;
  let owner: symbol | null = null;
  let activeClaims = 0, dormantDenied = 0;
  return {
    activate(token: symbol) { owner = token; },
    deactivate(token: symbol) { if (owner === token) owner = null; },
    isOwner(token?: symbol) { return token === undefined || owner === null || owner === token; },
    sample(now: number, frameMs: number, token?: symbol) {
      if (token !== undefined && owner !== null && owner !== token) return;
      if (now === last) return;
      last = now;
      pressure = Math.min(12,Math.max(0,pressure + (frameMs > 40 ? 2 : -.25)));
    },
    claim(now: number, token?: symbol) {
      if (token !== undefined && owner !== null && owner !== token) {
        dormantDenied++;
        return false;
      }
      if (now < next || pressure >= 8) return false;
      next = now + (pressure >= 4 ? 500 : 250);
      activeClaims++;
      return true;
    },
    stats() { return { activeClaims, dormantDenied, hasOwner: owner !== null, pressure }; },
    get constrained() { return pressure >= 4; },
    get suspended() { return pressure >= 8; },
  };
}

export const overlayBudget = createBudget();

export const templates = {
  perch: { channels: ['hips'], anchor: 'ledge' },
  brace: { channels: ['rightArm'], anchor: 'ledge' },
  swing: { channels: ['legs'], anchor: 'ledge' },
  lean: { channels: ['spine'], anchor: null },
  indicate: { channels: ['leftArm','rightArm','spine'], anchor: 'card' },
  guide: { channels: ['leftArm','rightArm','spine'], anchor: 'guidance' },
} as const;
type Layer = keyof typeof templates;

// Candidates arrive in priority order. One arm solver currently owns both
// arms during a side change, so never have a competing brace on that chain.
export function compose(candidates: Layer[], available: Anchor['id'][]) {
  const used = new Set<string>();
  return candidates.filter(name => {
    const {channels,anchor} = templates[name];
    if ((anchor && !available.includes(anchor)) || channels.some(c=>used.has(c))) return false;
    for (const c of channels) used.add(c);
    return true;
  });
}

type Intent = 'rest' | 'perch' | 'sway' | 'notice' | 'cheer';
type State = {
  now: number; clockMs: number; wallMs?: number; style: PersonalityStyle; supported: boolean; blocked: boolean;
  busy: boolean; guide: boolean; card: boolean;
};
export function createBodyDirector(random = Math.random, budget = overlayBudget, ownerToken?: symbol) {
  let history: Intent[] = [];
  let until = 0, last = 0, excitement = 0, pendingUntil = 0;
  let intent: Intent = 'rest', amplitude = 0, phase = 0;
  let quietUntil = 0;
  function reset() {
    history = [];
    until = last = excitement = pendingUntil = amplitude = phase = quietUntil = 0;
    intent = 'rest';
  }
  function stop(now: number) {
    intent = 'rest';
    pendingUntil = amplitude = excitement = 0;
    quietUntil = until = now + 2;
  }
  return {
    reset, stop,
    finish(now: number) { pendingUntil = now + 1.6; until = now; },
    history: () => history.slice(),
    step(s: State) {
      if (ownerToken !== undefined && !budget.isOwner(ownerToken)) {
        return {intent:'rest' as Intent,celebrate:false,layers:[] as Layer[],swing:0,lean:0};
      }
      const {now,style,supported} = s;
      const dt = Math.min(.1,Math.max(0,now-last));
      last = now;
      excitement *= Math.exp(-dt/6);
      const mood = style.mood;
      const level = mood && mood.minutes > 0 && s.wallMs !== undefined
        ? unit(mood.intensity)*unit(1-(s.wallMs-mood.setAtMs)/(60000*mood.minutes)) : 0;
      const quiet = mood && ['sleepy','concerned','calm'].includes(mood.name) ? level : 0;
      const lively = mood && ['playful','excited','cheerful'].includes(mood.name) ? level : 0;
      const energy = unit(style.movementEnergy*(1 + .3*lively - .65*quiet));
      const frequency = unit(style.gestureFrequency);
      const expressive = unit(style.expressiveness);
      let celebrate = false;
      if (s.blocked || budget.suspended || now < quietUntil || !frequency || !energy) {
        pendingUntil = amplitude = 0;
        intent = 'rest';
        until = now;
        const layers: Layer[] = s.guide ? ['guide'] : s.card ? ['indicate'] : [];
        return {intent,celebrate,layers,swing:0,lean:0};
      }
      if (!supported && intent === 'perch') { intent = 'rest'; until = now; }
      if (!s.guide && !s.card && !s.busy && now >= until && budget.claim(s.clockMs, ownerToken)) {
        const result = pendingUntil > now;
        pendingUntil = 0;
        if (result) excitement = Math.min(1,excitement+.55);
        const choices: [Intent,number][] = [
          ['rest', .35 + (1-frequency)*.65],
          ['perch', supported ? frequency*energy*3 : 0],
          ['sway', frequency*energy*(.65+excitement)],
          ['notice', result ? expressive*2 : 0],
          ['cheer', result && !supported ? expressive*energy*frequency*5 : 0],
        ];
        for (const option of choices) if (option[0] !== 'rest' && history.slice(-2).includes(option[0])) option[1] *= .2;
        let draw = random()*choices.reduce((sum,c)=>sum+c[1],0);
        intent = choices.find(c=>(draw-=c[1])<0)?.[0] ?? 'rest';
        celebrate = intent === 'cheer';
        history.push(intent);
        if (history.length > 12) history.shift();
        until = now + (result ? 1.2 : 2.5) + random()*2;
      }
      const engaged = !s.busy && !s.guide && !s.card && intent !== 'rest' && intent !== 'cheer';
      amplitude += ((engaged ? energy : 0)-amplitude)*(1-Math.exp(-dt*5));
      phase += dt*(2.1+energy+excitement);
      const candidates: Layer[] = [], anchors: Anchor['id'][] = [];
      if (s.guide) { candidates.push('guide'); anchors.push('guidance'); }
      if (s.card) { candidates.push('indicate'); anchors.push('card'); }
      if (supported) {
        anchors.push('ledge');
        candidates.push('perch');
        if (intent === 'perch' && !s.busy && !budget.constrained) candidates.push('brace');
        if (!s.busy && amplitude > .001) candidates.push('swing');
      }
      if (!s.busy && amplitude > .001) candidates.push('lean');
      const layers = compose(candidates,anchors);
      return {intent,celebrate,layers,
        swing: layers.includes('swing') ? Math.sin(phase)*amplitude*.21 : 0,
        lean: layers.includes('lean') ? amplitude*(intent==='notice' ? .12 : Math.sin(phase*.45)*.045) : 0};
    },
  };
}

// One suspended local activity, never a tool call, user request or conversation.
export function createActivityMemory() {
  let saved: {name:string; offset:number; remaining:number; expires:number} | undefined;
  let readyAt=0;
  return {
    reset(){saved=undefined;},
    pause(now:number, activity:{name:string;until:number}|null, offset:number) {
      if(activity && activity.until-now>.65 && Number.isFinite(offset) && offset>=0)
        saved={name:activity.name, offset, remaining:activity.until-now, expires:now+180};
      readyAt=now+.65;
    },
    get waiting(){return Boolean(saved);},
    resume(now:number) {
      if(!saved || now<readyAt)return;
      const item=saved;
      saved=undefined;
      if(now>=item.expires)return;
      return {name:item.name,offset:item.offset,until:now+item.remaining};
    },
  };
}

// Work in logical screen coordinates. Do not derive the next scale from a
// silhouette already multiplied by that scale, which would oscillate.
export function fitBody(preferred:number, current:number, hit:Rect|undefined,
  support:Rect|null, view:Rect|undefined) {
  if(!hit || !finiteRect(hit) || !Number.isFinite(current) || current<=0)return preferred;
  let limit=preferred;
  if(view && finiteRect(view)){
    const feet=hit.y+hit.height;
    const centre=hit.x+hit.width/2;
    const room=Math.min(centre-view.x,view.x+view.width-centre);
    limit=Math.min(limit,current*(feet-view.y-10)/hit.height,current*(2*room-12)/hit.width);
  }
  if(support && finiteRect(support)){
    // Never grow past the resting size while seated. A transient arm reach
    // must not change the body's footprint.
    limit=Math.min(limit,current*support.width/(hit.height*.65));
  }
  return Math.max(.55,limit);
}
export function finiteRect(r:Rect) {
  return [r.x,r.y,r.width,r.height].every(Number.isFinite)&&r.width>0&&r.height>0;
}

export function createSupportTracker(){
  let previous:Rect|null=null, lostAt=-Infinity, shift=0, changedAt=-Infinity;
  return {
    reset(){previous=null;lostAt=changedAt=-Infinity;shift=0;},
    observe(next:Rect|null,now:number){
      const surface=next&&finiteRect(next)?next:null;
      if(previous&&!surface)lostAt=now;
      if(previous&&surface){
        const dx=surface.x-previous.x;
        if(Math.abs(dx)>1){
          shift=Math.max(-1,Math.min(1,dx/50));
          changedAt=now;
        }
      }
      previous=surface?{...surface}:null;
      return surface;
    },
    recovering(now:number){return now-lostAt>=0 && now-lostAt<.65;},
    lean(now:number){
      const t=Math.min(1,Math.max(0,(now-lostAt)/.65));
      const recovery=t<1?.095*Math.sin(t*Math.PI*2)*(1-t):0;
      return recovery-.065*shift*Math.exp(-Math.max(0,now-changedAt)*7);
    }
  };
}
