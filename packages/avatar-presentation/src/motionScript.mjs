// Motion scripts: small keyframed poses the avatar plays over its base clip.
// Pure data and sampling; the renderer's motion layer applies the result.
//
// Conventions (see the assistant-avatar-motion skill):
// - bones: degrees [x, y, z] added to the active clip, VRM 1.0 frame (it faces +Z,
//   its left is +X). Positive x bends the spine/head forward, positive head y
//   turns to its left, positive head z tilts towards its right shoulder.
// - hands: IK targets. `at` is an anchor name or [x, y, z] from the hips, in body
//   heights; `offset` adds to it. x is outward for that hand (negative crosses
//   the midline), y up, z forward.
//   Optional direction points from wrist to fingertips in the same axes,
//   with palm indicating which way the palm should face.
// - root: x, y, z in body heights on screen axes (x to the viewer's right, y up,
//   z towards the viewer) and yaw, pitch, roll in degrees about its middle.
//   Pitch 90 lies face down with the head towards the viewer, -60 lies back.
//   Pitch and roll do not wrap: she never turns right over.
//
// These are poses to head for, not the finished movement: the motion layer
// follows them with springs, so limbs trail the body and settle on their own.

export const MOTION_BONES=['hips','spine','chest','upperChest','neck','head','leftShoulder','rightShoulder','leftUpperArm','rightUpperArm','leftLowerArm','rightLowerArm','leftHand','rightHand','leftUpperLeg','rightUpperLeg','leftLowerLeg','rightLowerLeg','leftFoot','rightFoot'];
export const HAND_ANCHORS=['hips','belly','chest','front','lap','chin','cheek','mouth','eyes','forehead','top','ear','shoulder','hip','side','out','up','forward','floor','back','ledge','cursor','target'];
export const HAND_SHAPES={
  relaxed:[.3,.35,.4,.45,.2],open:[0,0,0,0,0],fist:[1,1,1,1,.8],point:[0,1,1,1,.7],
  peace:[0,0,1,1,.7],thumbsUp:[1,1,1,1,-.4],pinch:[.55,.3,.3,.3,.6],grip:[.75,.8,.85,.9,.55],
};
export const PROP_KINDS=['book','notepad','pen','mug','magnifier','phone','laptop','keyboard','dumbbell','wand','lightbulb','sparkles','symbol','parcel'];
/** Whole anime faces, for any model. `smug` and `wink` are one-sided: below zero mirrors them. */
export const FACES=['smile','laugh','smug','shy','love','crying','star','hollow','shout','pout','deadpan','gasp','wink'];
export const FACE_NAMES=['happy','angry','sad','relaxed','surprised','blink','aa','oh',...FACES];
export const EASES=['inOut','linear','in','out','settle'];
export const ROOT_LIMITS={x:[-1.5,1.5],y:[-.9,1.5],z:[-2.5,1.1],yaw:[-180,180],pitch:[-180,180],roll:[-180,180]};
const ROOT_AXES=Object.keys(ROOT_LIMITS);
const NAME=/^[a-z0-9][a-z0-9-]{0,39}$/;
const LIMIT={hips:[90,180,60],spine:[60,45,40],chest:[45,40,35],upperChest:[40,35,30],neck:[45,60,40],head:[60,80,45]};

const finite=value=>typeof value==='number'&&Number.isFinite(value);
const clamp=(value,lo,hi)=>Math.min(hi,Math.max(lo,value));
const triple=(value,limit,label)=>{
  if(!Array.isArray(value)||value.length!==3||!value.every(finite))throw new Error(`${label} must be three numbers.`);
  return value.map((v,i)=>clamp(v,-limit[i],limit[i]));
};

function fields(value,path,allowed){
  if(!value||typeof value!=='object'||Array.isArray(value))throw new Error(`${path} must be an object.`);
  for(const key of Object.keys(value)){
    if(!allowed.includes(key))throw new Error(`${path}.${key}: unknown field. Use ${allowed.join(', ')}.`);
  }
}
function choice(value,allowed,path,fallback){
  if(value===undefined&&fallback!==undefined)return fallback;
  if(!allowed.includes(value))throw new Error(`${path}: unknown value ${JSON.stringify(value)}. Use one of ${allowed.join(', ')}.`);
  return value;
}

/** Validate and normalize a script. Throws on structure it cannot use; clamps values. */
export function normalizeMotion(input){
  if(!input||typeof input!=='object'||Array.isArray(input))throw new Error('A motion is a JSON object.');
  if(JSON.stringify(input).length>64*1024)throw new Error('A motion must be at most 64 KiB.');
  fields(input,'motion',['name','label','duration','loop','stance','hold','gaze','keys','props']);
  for(const key of ['loop','hold']){
    if(input[key]!==undefined&&typeof input[key]!=='boolean')throw new Error(`${key} must be a boolean.`);
  }
  if(input.label!==undefined&&typeof input.label!=='string')throw new Error('label must be a string.');
  const name=input.name;
  if(typeof name!=='string'||!NAME.test(name))throw new Error('A motion name is 1–40 lowercase letters, digits or dashes.');
  if(!finite(input.duration))throw new Error('duration must be a number of seconds.');
  if(!Array.isArray(input.keys)||input.keys.length<1||input.keys.length>64)throw new Error('keys must list 1–64 keyframes.');
  const motion={
    name,label:typeof input.label==='string'?input.label.slice(0,60):name,
    duration:clamp(input.duration,.3,30),loop:Boolean(input.loop),
    stance:choice(input.stance,['stand','any'],'stance','any'),
    hold:Boolean(input.hold),gaze:choice(input.gaze,['own','follow','viewer'],'gaze','follow'),
    keys:[],props:[],
  };
  let previous=-1;
  for(const [index,key] of input.keys.entries()){
    const label=`keys[${index}]`;
    fields(key,label,['t','ease','bones','hands','root','face']);
    const t=key.t===undefined&&input.keys.length===1?0:key.t;
    if(!finite(t)||t<0||t>1)throw new Error(`${label}.t must be a fraction from 0 to 1.`);
    if(t<previous)throw new Error(`${label}.t: keys must be in time order.`);
    previous=t;
    const out={t,ease:choice(key.ease,EASES,label+'.ease','inOut')};
    if(key.bones!==undefined){
      fields(key.bones,label+'.bones',MOTION_BONES);
      out.bones={};
      for(const [bone,value] of Object.entries(key.bones)){
        out.bones[bone]=triple(value,LIMIT[bone]??[180,180,180],`${label}.bones.${bone}`);
      }
    }
    if(key.hands!==undefined){
      fields(key.hands,label+'.hands',['left','right']);
      out.hands={};
      for(const [side,hand] of Object.entries(key.hands)){
        if(hand===null){out.hands[side]=null;continue;}
        const path=`${label}.hands.${side}`;
        fields(hand,path,['at','offset','direction','palm','shape','elbow']);
        if(hand.at===undefined&&hand.offset===undefined)throw new Error(`${path}.at: specify a wrist anchor or coordinates.`);
        const target={};
        if(typeof hand.at==='string'){
          if(!HAND_ANCHORS.includes(hand.at))throw new Error(`${path}.at: unknown anchor "${hand.at}". Use one of ${HAND_ANCHORS.join(', ')}.`);
          target.at=hand.at;
        }else target.at=hand.at===undefined?'hips':triple(hand.at,[1,1.5,1],path+'.at');
        target.offset=hand.offset===undefined?[0,0,0]:triple(hand.offset,[.6,.6,.6],path+'.offset');
        if(hand.direction!==undefined){
          target.direction=triple(hand.direction,[1,1,1],path+'.direction');
          const length=Math.hypot(...target.direction);
          if(length<1e-5)throw new Error(path+'.direction must be nonzero.');
          // An omitted palm is free to turn down for a sideways reach.
          const fallback=Math.abs(target.direction[0])>.995*length?'down':'in';
          target.palm=choice(hand.palm,['in','up','down','front','back'],path+'.palm',fallback);
          const axis=target.palm==='in'?0:['up','down'].includes(target.palm)?1:2;
          if(Math.abs(target.direction[axis])>.995*length){
            throw new Error(path+'.palm must face across the fingers. Choose a palm perpendicular to direction.');
          }
        }else if(hand.palm!==undefined)throw new Error(path+'.palm requires direction.');
        if(hand.shape!==undefined&&(typeof hand.shape!=='string'||!Object.hasOwn(HAND_SHAPES,hand.shape))){
          throw new Error(`${path}.shape must be one of ${Object.keys(HAND_SHAPES).join(', ')}.`);
        }
        target.shape=hand.shape??null;
        target.elbow=choice(hand.elbow,['out','down'],path+'.elbow','down');
        out.hands[side]=target;
      }
    }
    if(key.root!==undefined){
      fields(key.root,label+'.root',ROOT_AXES);
      out.root={};
      for(const [axis,value] of Object.entries(key.root)){
        if(!finite(value))throw new Error(`${label}.root.${axis} must be a number.`);
        out.root[axis]=clamp(value,...ROOT_LIMITS[axis]);
      }
    }
    if(key.face!==undefined){
      fields(key.face,label+'.face',FACE_NAMES);
      out.face={};
      for(const [face,value] of Object.entries(key.face)){
        if(!finite(value))throw new Error(`${label}.face.${face} must be a number.`);
        out.face[face]=clamp(value,face==='smug'||face==='wink'?-1:0,1);
      }
    }
    motion.keys.push(out);
  }
  if(input.props!==undefined&&(!Array.isArray(input.props)||input.props.length>6))throw new Error('props must be an array of up to six items.');
  for(const [index,prop] of (input.props??[]).entries()){
    const path=`props[${index}]`;
    fields(prop,path,['kind','hand','from','to','color','text']);
    choice(prop.kind,PROP_KINDS,path+'.kind');
    const hand=choice(prop.hand,['left','right','both','head'],path+'.hand',defaultPropHand(prop.kind));
    for(const key of ['from','to'])if(prop[key]!==undefined&&!finite(prop[key]))throw new Error(`${path}.${key} must be a number.`);
    const from=clamp(prop.from??0,0,1),to=clamp(prop.to??1,from,1);
    if(prop.text!==undefined&&typeof prop.text!=='string')throw new Error(path+'.text must be a string.');
    if(prop.color!==undefined&&(typeof prop.color!=='string'||!/^#[0-9a-f]{6}$/i.test(prop.color)))throw new Error(path+'.color must be #rrggbb.');
    const color=prop.color??null;
    motion.props.push({kind:prop.kind,hand,from,to,color,text:typeof prop.text==='string'?[...prop.text].slice(0,4).join(''):'?'});
  }
  return motion;
}

function defaultPropHand(kind){
  if(kind==='book'||kind==='laptop'||kind==='parcel')return 'both';
  if(kind==='notepad')return 'left';
  if(kind==='lightbulb'||kind==='symbol')return 'head';
  return 'right';
}

export function ease(kind,f){
  if(kind==='linear')return f;
  if(kind==='in')return f*f;
  if(kind==='out')return 1-(1-f)*(1-f);
  // Gets going gently, then takes most of its time arriving.
  if(kind==='settle')return ease('inOut',1-(1-f)**1.6);
  return f*f*(3-2*f);
}

/** Channel keys: the keyframes that set `read(key)`, in order. */
function channel(motion,read){return motion.keys.filter(key=>read(key)!==undefined).map(key=>({t:key.t,ease:key.ease,value:read(key)}));}

/** Bracketing keys, blend and length of the span for `u` (0..1 through the motion). Loops wrap. */
function bracket(keys,u,loop){
  if(keys.length===1)return {a:keys[0],b:keys[0],f:0,span:1};
  let i=keys.findIndex(key=>key.t>u);
  if(i===-1){
    if(!loop)return {a:keys.at(-1),b:keys.at(-1),f:0,span:1};
    const a=keys.at(-1),b=keys[0],span=1-a.t+b.t;
    return {a,b,f:span>0?ease(b.ease,(u-a.t)/span):0,span};
  }
  if(i===0){
    if(!loop)return {a:keys[0],b:keys[0],f:0,span:1};
    const a=keys.at(-1),b=keys[0],span=1-a.t+b.t;
    return {a,b,f:span>0?ease(b.ease,(u+1-a.t)/span):0,span};
  }
  const a=keys[i-1],b=keys[i],span=b.t-a.t;
  return {a,b,f:span>0?ease(b.ease,(u-a.t)/span):1,span};
}

const mix=(a,b,f)=>a+(b-a)*f;
function mixYaw(a,b,f){
  const delta=b-a;
  return a+(Math.abs(delta)>180?delta-360*Math.sign(delta):delta)*f;
}
const mixAngles=(a,b,f)=>a.map((v,i)=>i===1?mixYaw(v,b[i],f):mix(v,b[i],f));
export function shapeCurls(shape){return typeof shape==='string'&&Object.hasOwn(HAND_SHAPES,shape)?HAND_SHAPES[shape]:HAND_SHAPES.relaxed;}

/** Progress through a motion: `u` 0..1 and whether a one-shot has finished. */
export function motionProgress(motion,time){
  const raw=Math.max(0,time)/motion.duration;
  return motion.loop?{u:raw%1,done:false,cycles:Math.floor(raw)}:{u:Math.min(1,raw),done:raw>=1,cycles:0};
}

/**
 * Sample at `time` seconds. Hand targets are returned as bracketing targets and
 * a blend, because anchors resolve against the live skeleton. `spans` is how long
 * each channel has for the stretch it is in, in seconds: quick work is followed closely.
 */
export function sampleMotionScript(motion,time){
  const {u,done}=motionProgress(motion,time);
  const bones={},spans={};
  const seconds=span=>span*motion.duration;
  const names=new Set(motion.keys.flatMap(key=>Object.keys(key.bones??{})));
  for(const name of names){const {a,b,f,span}=bracket(channel(motion,key=>key.bones?.[name]),u,motion.loop);bones[name]=mixAngles(a.value,b.value,f);spans[name]=seconds(span);}
  const hands={};
  for(const side of ['left','right']){
    const keys=channel(motion,key=>key.hands?.[side]===undefined?undefined:key.hands[side]);
    if(!keys.length)continue;
    const {a,b,f,span}=bracket(keys,u,motion.loop);
    if(!a.value&&!b.value)continue;
    spans[side]=seconds(span);
    // A null target releases the hand: blend weight falls to the clip's pose.
    const from=a.value??b.value,to=b.value??a.value,weight=mix(a.value?1:0,b.value?1:0,f);
    hands[side]={from,to,f,weight,curls:shapeCurls(from.shape).map((c,i)=>mix(c,shapeCurls(to.shape)[i],f)),shaped:Boolean(from.shape||to.shape),elbowOut:mix(from.elbow==='out'?1:0,to.elbow==='out'?1:0,f)};
  }
  const root={};
  for(const axis of ROOT_AXES){const keys=channel(motion,key=>key.root?.[axis]);if(keys.length){const {a,b,f,span}=bracket(keys,u,motion.loop);root[axis]=(axis==='yaw'?mixYaw:mix)(a.value,b.value,f);spans[axis]=seconds(span);}}
  const face={};
  for(const name of FACE_NAMES){const keys=channel(motion,key=>key.face?.[name]);if(keys.length){const {a,b,f}=bracket(keys,u,motion.loop);face[name]=mix(a.value,b.value,f);}}
  const props=motion.props.map(prop=>{
    const edge=.06,visible=u>=prop.from&&u<=prop.to;
    const pop=prop.from<=0&&prop.to>=1?1:visible?Math.min(1,(u-prop.from)/edge,(prop.to-u)/edge):0;
    return {...prop,scale:Math.max(0,Math.min(1,pop))};
  });
  return {u,done,bones,hands,root,face,props,spans};
}

/**
 * A motion that can be kept up has a middle to rock to and fro in. `span` is where
 * that middle starts and ends; one round of it takes `round` seconds, and it is
 * entered and left at the motion's own speed, so nothing shows the seam.
 */
function middle(motion,span){
  const half=(span[1]-span[0])*motion.duration/2;
  return {at:span[0]*motion.duration+half,half,round:2*Math.PI*half};
}
/** How long `motion` runs when asked for about `seconds`: whole rounds only. */
export function lingers(motion,span,seconds){
  if(!span)return motion.duration;
  const {round}=middle(motion,span);
  return motion.duration+Math.max(0,Math.round((seconds-motion.duration)/round))*round;
}
/** Where in the motion it is, `time` seconds into a run of `seconds`. */
export function lingerTime(motion,span,seconds,time){
  if(!span||seconds<=motion.duration)return time;
  const {at,half}=middle(motion,span),extra=seconds-motion.duration;
  return time<=at?time:time<at+extra?at+half*Math.sin((time-at)/half):time-extra;
}

/** Whether a motion leaves the ground: it travels in depth or sideways, or leans on nothing. */
export function airborne(motion){
  return motion.keys.some(key=>key.root&&['x','z','pitch','roll'].some(axis=>key.root[axis]));
}

/** The same motion for travel the other way: left and right trade places. */
export function mirrorMotion(motion){
  const other=name=>name.startsWith('left')?'right'+name.slice(4):name.startsWith('right')?'left'+name.slice(5):name;
  const flip=(name,value)=>['x','yaw','roll'].includes(name)?-value:value;
  return {...motion,
    keys:motion.keys.map(key=>({...key,
      ...(key.bones&&{bones:Object.fromEntries(Object.entries(key.bones).map(([name,[x,y,z]])=>[other(name),[x,-y,-z]]))}),
      ...(key.hands&&{hands:Object.fromEntries(Object.entries(key.hands).map(([side,hand])=>[other(side),hand]))}),
      ...(key.root&&{root:Object.fromEntries(Object.entries(key.root).map(([axis,value])=>[axis,flip(axis,value)]))}),
    })),
    props:motion.props.map(prop=>({...prop,hand:other(prop.hand)})),
  };
}

// --- Choosing what to play -------------------------------------------------

const TOOL_MOTIONS=[
  [/(web_?search|search_web|x_search|lookup|find)/i,'investigate'],
  [/(browse|browser|fetch|extract|read|research|session_search|vision|document|pdf|scrape)/i,'read'],
  [/(image|draw|paint|sketch|diagram|canvas)/i,'write'],
  [/(write|patch|edit|file|memory|note|todo|skill|plan)/i,'write'],
  [/(terminal|exec|shell|code|run|command|process|python|git)/i,'type'],
  [/(delegate|kanban|cron|agent|task|team)/i,'talk'],
];

/** The motion that suits a tool, by its id. */
export function toolMotion(toolId){
  if(typeof toolId!=='string'||!toolId)return 'type';
  for(const [pattern,name] of TOOL_MOTIONS)if(pattern.test(toolId))return name;
  return 'type';
}

/**
 * What Hermes work of its own looks like (a scheduled job): these words are all the
 * body is ever told about it, never a title, a file name or a page.
 */
export const OWN_WORK={explore:'read',research:'investigate',choosing:'hum',searching:'investigate',reading:'read',writing:'write',tinkering:'tinker',stuck:'think'};
/** Things that happen once: she is glad about it, goes back to something, or is interrupted. */
export const OWN_MOMENTS={pleased:'clap',again:'nod',interrupted:'caught'};

/**
 * The motion its current activity calls for, or null for the plain clip.
 * `background` is one of `OWN_WORK`.
 */
export function activityMotion({phase,toolId,speaking,spoken=0,seated,lying,sleeping,background}){
  if(lying||sleeping)return null;
  if(phase==='thinking')return 'think';
  if(phase==='working')return toolMotion(toolId);
  if(phase==='approval'||phase==='error')return null;
  // A long answer gets bigger gestures now and then.
  if(speaking)return spoken%20>11?'story':'talk';
  if(background&&Object.hasOwn(OWN_WORK,background))return OWN_WORK[background];
  return null;
}

/** Idle flourishes, chosen now and then while it has nothing to do. */
export const STANDING_FLOURISHES=[['cloud',5],['belly',5],['drift',4],['wiggle',2],['stretch',3],['hum',3],['sip',2],['phone',2],['levitate',2],['pushups',1],['clap',1],['yawn',1]];
// None of these looks like work: she reads, writes and types only while she really does.
export const SEATED_FLOURISHES=[['perch-lean',3],['cloud',4],['belly',4],['drift',3],['sip',3],['phone',2],['think',1]];

/** Moves off the ground, for a personality with some energy to spare. */
export const AIR_FLOURISHES=['cloud','belly','wiggle','drift'];
/** Lying about in the air, which suits a quiet character just as well. */
const LOUNGES=['cloud','belly','drift'];
const RESTLESS=['yawn','phone','stretch','drift'];

export function createFlourishes(random=Math.random){
  let next=null,unanswered=0;
  /** @type {string[]} */
  let recent=[];
  const chose=name=>{recent=[name,...recent].slice(0,3);return name;};
  return {
    reset(){next=null;unanswered=0;},
    /** Busy until then: the next one is counted from there. */
    rest(until){next=Math.max(next??0,until+15);},
    dismiss(elapsed){next=elapsed+600;unanswered=4;},
    /** A flourish name when one is due; `energy` 0..1 scales how often. */
    pick(elapsed,{seated,energy,sleepy,expressive=false,lively=false,floats=lively,boredom=0}){
      if(energy<=0)return null;
      if(next===null){next=elapsed+(25+30*random())/Math.max(.25,energy);return null;}
      if(elapsed<next)return null;
      // Quiet idle play becomes a little rarer when the person leaves Avatar alone.
      if(!expressive)unanswered=Math.min(4,unanswered+1);
      next=elapsed+(35+50*random())*(expressive?1:1+.25*unanswered)*(1-.4*boredom)/Math.max(.25,energy);
      if(sleepy&&!seated)return chose('yawn');
      const table=(seated?SEATED_FLOURISHES:STANDING_FLOURISHES).filter(([name])=>!recent.includes(name)&&(lively||floats&&LOUNGES.includes(name)||!AIR_FLOURISHES.includes(name))&&(expressive||!['levitate','pushups','clap','hum'].includes(name)))
        .map(([name,w])=>/** @type {[string,number]} */([name,RESTLESS.includes(name)?w*(1+2*boredom):w]));
      const total=table.reduce((sum,[,w])=>sum+w,0);
      let roll=random()*total;
      for(const [name,w] of table){roll-=w;if(roll<=0)return chose(name);}
      return table.length?chose(table.at(-1)[0]):null;
    },
  };
}
