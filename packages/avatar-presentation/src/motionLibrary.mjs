// Built-in motion scripts. Same format an agent writes for `avatar motion play`
// (see motionScript.mjs and the assistant-avatar-motion skill). Hand targets are
// IK anchors, so each motion fits any VRM's proportions.

const hand=(at,offset,shape,direction,palm)=>({at,offset,shape,direction,palm});
const both=(...args)=>({left:hand(...args),right:hand(...args)});
const ponder=(y,shape='grip')=>hand('cheek',[-.012,y+.041,.01],shape,[.12,1,-.18],'in');
const pages=()=>both('front',[.092,-.012,-.077],'grip',[-.3,.8,.45]);
const stroke=(x,y)=>hand('front',[x,y+.019,-.04],'pinch',[-.8,-.25,.4],'down');
const keys=(x,y)=>hand('front',[x,y,-.08],'open',[0,-.24,1],'down');
const tell=(x,y)=>hand('chest',[x,y,.035],'open',[.55,.6,.75],'up');
const lens=(x,y)=>hand('eyes',[x,y-.108,.008],'grip',[-.35,.7,.5]);
const clap=(x,y)=>both('chest',[x,y,.058],'open',[-.045,1,.45]);
const shrug=()=>both('chest',[.203,-.022,.008],'open',[1,.22,.5],'up');
const carry=(x,y,shape='grip')=>({
  left:hand('front',[.095+x,y,-.07],shape,[-.18,.3,1]),
  right:hand('front',[.095-x,y,-.07],shape,[-.18,.3,1]),
});
const wave=(x,tilt)=>({right:hand('shoulder',[x,.059,.088],'open',[tilt,1,.1],'front')});
const release={left:null,right:null};
/** Parts that move to their own time are written apart and put in order here. */
const timed=keys=>keys.sort((a,b)=>a.t-b.t);
/** Anime faces held for part of a motion: name, from, to, how strongly. */
const FELT={
  scold:[['shout',.14,.42,1],['pout',.46,.6,1],['shout',.64,.86,1]],
  wave:[['wink',.46,.76,1]],shrug:[['deadpan',.2,.78,1]],present:[['smug',.26,.8,1]],phone:[['smile',.48,.7,1]],
  story:[['gasp',.16,.27,.9],['star',.32,.42,.9],['smug',.72,.88,.9]],investigate:[['deadpan',.5,.74,.7]],
  wiggle:[['love',.14,.86,1]],cheer:[['star',.3,.74,1]],peer:[['star',.3,.58,.8],['smug',.64,.9,-1]],
  'drive-oops':[['gasp',.16,.46,1],['shy',.6,.88,.8]],
};
const felt=motion=>FELT[motion.name]?{...motion,keys:timed([...motion.keys,...FELT[motion.name].flatMap(([face,from,to,by])=>
  [[from,0],[from+.02,by],[to,by],[to+.02,0]].map(([t,value])=>({t,face:{[face]:value}})))])}:motion;
// Legs in the air: each side as [thigh, knee], thigh up and knee back in degrees.
const legs=(left,right,feet=25)=>({
  leftUpperLeg:[-left[0],0,0],leftLowerLeg:[left[1],0,0],leftFoot:[feet,0,0],
  rightUpperLeg:[-right[0],0,0],rightLowerLeg:[right[1],0,0],rightFoot:[feet,0,0],
});
const onGround={...legs([0,0],[0,0],0),spine:[0,0,0]};
const still={x:0,y:0,z:0,yaw:0,pitch:0,roll:0};
const pillow=()=>both('top',[.075,-.045,-.055],'relaxed',[-1,.1,-.2],'front');
// Trailing by her sides as she flies, not held out like wings.
// The leading arm finds the turn first. The other hand and the feet
// trail the rib cage. Mirroring the whole script also swaps the lead.
const bank=(lift,trail)=>({
  left:hand('out',[-.135,lift,.075],'relaxed',[.9,.08,.22],'down'),
  right:hand('out',[-.17,trail,.012],'relaxed',[.82,-.24,.13],'down'),
});
const wings=y=>both('side',[.07,.02+y*.5,-.06],'relaxed',[.35,-1,-.1],'in');
const sweep=()=>both('side',[.1,0,-.1],'open',[.3,-1,-.2],'back');
const star=()=>both('up',[.2,-.12,.03],'open',[.75,1,.1],'front');
const spread=y=>both('side',[.09,.06+y,.03],'relaxed',[.5,-1,.2],'in');
// Hanging by the hips, a little in front.
const low=()=>both('side',[.045,.035,.06],'relaxed',[.3,-1,.25],'in');
const loose=()=>both('side',[.055,.055,.07],'relaxed',[.4,-1,.35],'in');
// Support the jaw from either side. Keep the fingers off the mouth.
const cupped=()=>both('cheek',[0,0,0],'relaxed',[.36,1,-.24],'in');
const embrace=()=>({left:hand('chest',[-.035,.012,.0],'relaxed',[-1,.35,-.45],'back'),right:hand('chest',[-.03,-.04,.012],'relaxed',[-1,.3,-.45],'back')});
const curl=()=>both('front',[.07,-.12,-.06],'fist',[-.3,-.2,.6],'in');

// Palms on the glass between her and the person.
const glass=y=>both('forward',[.05,y,-.1],'open',[.12,1,.18],'front');
const fistOnHip=()=>hand('hip',[.03,.045,.045],'fist',[-.75,-.35,.45],'down');
const wag=(x,y)=>hand('shoulder',[x,.05+y,.2-y],'point',[-.1,1,.35-3*y],'in');
const shaken=y=>hand('chest',[.13,-.05+y,.1],'fist',[-.25,.7,.6],'in');

const shakenBoth=()=>({left:shaken(.02),right:shaken(.02)});
const held=()=>both('chin',[.12,-.05,.05],'grip',[-.05,.6,.8],'down');

const MOTIONS=[
  {name:'think',label:'Thinking',duration:7.2,loop:true,stance:'any',gaze:'own',keys:[
    {t:0,hands:{right:ponder(-.057),left:hand('chest',[-.042,-.069,.006],'relaxed',[-1,.22,.1],'up')},bones:{head:[6,-8,6],spine:[4,0,2]},face:{relaxed:.18}},
    {t:.18,bones:{head:[8,-12,7]}},
    {t:.32,bones:{head:[-12,17,-6],spine:[0,5,-3]},hands:{right:ponder(-.05,'point')},face:{relaxed:.04}},
    {t:.55,bones:{head:[-10,14,-5]},hands:{right:ponder(-.05,'point')}},
    {t:.6,hands:{right:ponder(-.065,'point')}},
    {t:.65,hands:{right:ponder(-.052,'point')}},
    {t:.79,bones:{head:[3,5,3],spine:[3,1,1]},hands:{right:ponder(-.058)}},
  ],props:[{kind:'symbol',text:'?',from:.28,to:.67}]},

  {name:'read',label:'Reading a book',duration:9,loop:true,stance:'any',gaze:'own',keys:[
    {t:0,hands:pages(),bones:{head:[18,-6,0],spine:[4,0,0]},face:{relaxed:.22}},
    {t:.28,bones:{head:[20,5,2]}},
    {t:.36,bones:{head:[21,-5,1]}},
    {t:.64,bones:{head:[22,6,0]},hands:pages()},
    {t:.73,hands:{right:hand('front',[-.02,.012,-.09],'pinch',[-1,.45,.35])}},
    {t:.84,hands:pages(),bones:{head:[16,-4,-1]}},
  ],props:[{kind:'book',hand:'both'}]},

  {name:'write',label:'Writing things down',duration:4.6,loop:true,stance:'any',gaze:'own',keys:[
    {t:0,hands:{left:hand('front',[.102,-.012,-.075],'grip',[-.4,.6,.45]),right:stroke(.05,.046)},bones:{head:[18,5,-4],spine:[5,0,0]},face:{relaxed:.15,happy:.1}},
    ...[.045,.029,.013].flatMap((y,i)=>[
      {t:.04+i*.26,hands:{right:stroke(.05,y)}},
      {t:.11+i*.26,hands:{right:stroke(.027,y-.006)}},
      {t:.14+i*.26,hands:{right:stroke(.015,y)}},
      {t:.2+i*.26,hands:{right:stroke(-.009,y-.005)}},
    ]),
    {t:.8,bones:{head:[23,-2,1]},face:{happy:.26}},
    {t:.89,hands:{right:stroke(.047,.06)},bones:{head:[14,4,-2]}},
  ],props:[{kind:'notepad',hand:'left'},{kind:'pen',hand:'right'}]},

  {name:'type',label:'Typing',duration:1.6,loop:true,stance:'any',gaze:'own',keys:[
    {t:0,hands:{left:keys(.05,-.064),right:keys(.05,-.055)},root:{yaw:-23},bones:{head:[15,0,0],spine:[5,0,0]}},
    {t:.25,hands:{left:keys(.04,-.053),right:keys(.055,-.066)}},
    {t:.5,hands:{left:keys(.05,-.064),right:keys(.045,-.055)}},
    {t:.75,hands:{left:keys(.055,-.053),right:keys(.05,-.066)}},
  ],props:[{kind:'laptop',hand:'both'}]},

  {name:'talk',label:'Talking with its hands',duration:6,loop:true,stance:'any',keys:[
    {t:0,hands:both('chest',[.093,-.102,.025],'relaxed',[.24,.42,1],'up'),bones:{head:[0,0,0]},face:{happy:.25}},
    {t:.2,hands:{right:tell(.135,.002)},bones:{head:[4,-6,3]}},
    {t:.4,hands:both('chest',[.157,-.047,.05],'open',[.45,.42,1],'up'),bones:{head:[-3,0,0]}},
    {t:.6,hands:{left:tell(.118,.017),right:tell(.082,-.085)},bones:{head:[4,6,-3]}},
    {t:.8,hands:both('chest',[.093,-.102,.025],'relaxed',[.24,.42,1],'up'),bones:{head:[6,0,0]}},
  ]},

  {name:'story',label:'Telling a story',duration:9,loop:true,stance:'any',keys:[
    {t:0,hands:{left:tell(.09,-.09),right:tell(.09,-.08)},bones:{spine:[3,0,0],head:[0,0,0]},face:{happy:.3,surprised:0}},
    {t:.18,hands:{right:tell(.14,.045),left:tell(.07,-.1)},bones:{head:[-5,-12,4],spine:[2,-6,3]},face:{surprised:.4}},
    {t:.31,hands:{right:tell(.228,.016)},face:{happy:.45,surprised:.08}},
    {t:.42,hands:{right:tell(.14,-.055),left:tell(.115,-.06)},bones:{head:[5,1,-2]}},
    {t:.54,hands:both('front',[.055,.052,-.042],'open',[0,.6,1]),bones:{spine:[8,0,0],head:[-3,0,0]},face:{surprised:.3,happy:.18}},
    {t:.72,hands:{left:tell(.164,.037),right:tell(.083,-.095)},bones:{spine:[2,5,-3],head:[-6,12,-4]},face:{happy:.45,surprised:0}},
    {t:.83,hands:{left:tell(.224,-.01)},bones:{head:[2,6,-1]}},
  ],props:[{kind:'sparkles',hand:'right',from:.12,to:.4},{kind:'sparkles',hand:'left',from:.65,to:.92}]},

  {name:'investigate',label:'Searching with a magnifier',duration:6,loop:true,stance:'any',gaze:'own',keys:[
    {t:0,hands:{right:lens(.027,0),left:hand('hip',[0,.025,.035],'relaxed',[-.3,-1,.1])},bones:{head:[4,-12,4],spine:[5,-4,1]},face:{surprised:.15}},
    {t:.38,hands:{right:lens(.012,.004)},bones:{head:[0,8,-4],spine:[2,4,-2]},face:{surprised:.35}},
    {t:.55,hands:{right:lens(.015,0)},bones:{head:[3,9,-3]}},
    {t:.8,hands:{right:lens(.022,-.006)},bones:{head:[9,-6,2],spine:[7,-2,1]}},
  ],props:[{kind:'magnifier',hand:'right'}]},

  {name:'stretch',label:'Stretching',duration:3.6,stance:'stand',gaze:'own',keys:[
    {t:0,hands:release,bones:{spine:[0,0,0],head:[0,0,0]},face:{relaxed:.2,blink:0}},
    {t:.25,hands:both('up',[-.036,-.16,.07],'relaxed',[.22,1,.1],'front'),bones:{spine:[-10,0,0],head:[-15,0,0]},root:{y:.012},face:{relaxed:.6,blink:.8}},
    {t:.5,bones:{spine:[-8,0,-8]}},
    {t:.7,bones:{spine:[-8,0,8]}},
    {t:.85,hands:both('up',[-.036,-.16,.07],'relaxed',[.22,1,.1],'front'),bones:{spine:[-6,0,0]},root:{y:.012}},
    {t:1,hands:release,bones:{spine:[0,0,0],head:[0,0,0]},root:{y:0},face:{relaxed:.3,blink:0}},
  ]},

  {name:'hum',label:'Humming',duration:6,loop:true,stance:'stand',keys:[
    {t:0,hands:both('back',[0,0,0],'relaxed'),bones:{spine:[0,0,4],head:[0,0,-8],hips:[0,0,-3]},face:{happy:.4,relaxed:.35}},
    {t:.5,bones:{spine:[0,0,-4],head:[0,0,8],hips:[0,0,3]}},
  ],props:[{kind:'symbol',text:'♪',hand:'head'}]},

  {name:'sip',label:'Sipping tea',duration:5,stance:'any',keys:[
    {t:0,hands:release,bones:{head:[0,0,0]},face:{relaxed:.1,blink:0}},
    {t:.15,hands:{right:{at:'belly',offset:[0,0,.12],shape:'grip'},left:hand('chest',[.038,-.089,.035],'relaxed',[-1,.24,.3],'up')}},
    {t:.35,hands:{right:hand('mouth',[.018,-.065,.04],'grip',[-.6,.8,.2])},bones:{head:[-8,0,0]}},
    {t:.55,hands:{right:hand('mouth',[.018,-.065,.04],'grip',[-.6,.8,.2])},face:{relaxed:.7,blink:.6}},
    {t:.72,hands:{right:{at:'belly',offset:[0,0,.12],shape:'grip'}},bones:{head:[0,0,0]},face:{relaxed:.4,blink:0,happy:.3}},
    {t:.9,hands:{right:{at:'belly',offset:[0,0,.12],shape:'grip'},left:hand('chest',[.038,-.089,.035],'relaxed',[-1,.24,.3],'up')}},
    {t:1,hands:release,face:{relaxed:.1,happy:0}},
  ],props:[{kind:'mug',hand:'right',from:.08,to:.95}]},

  {name:'phone',label:'Checking its phone',duration:7,stance:'any',gaze:'own',keys:[
    {t:0,hands:release,bones:{head:[0,0,0]},face:{happy:0}},
    {t:.12,hands:{right:hand('front',[.009,.012,-.077],'grip',[0,1,.1]),left:hand('front',[.034,-.008,-.087],'relaxed',[-.4,1,0])},bones:{head:[15,0,0]}},
    {t:.34,hands:{left:hand('front',[.022,.017,-.097],'point',[-.6,1,.1])}},
    {t:.41,hands:{left:hand('front',[.036,-.004,-.092],'relaxed',[-.4,1,0])}},
    {t:.5,face:{happy:.45}},
    {t:.6,face:{happy:.15}},
    {t:.88,hands:{right:hand('front',[.009,.012,-.077],'grip',[0,1,.1]),left:hand('front',[.034,-.008,-.087],'relaxed',[-.4,1,0])},bones:{head:[15,0,0]}},
    {t:1,hands:release,bones:{head:[0,0,0]},face:{happy:0}},
  ],props:[{kind:'phone',hand:'right',from:.08,to:.92}]},

  {name:'levitate',label:'Floating',duration:7,stance:'stand',hold:true,keys:[
    {t:0,root:{y:0},hands:release,bones:{leftUpperLeg:[0,0,0],rightUpperLeg:[0,0,0],leftLowerLeg:[0,0,0],rightLowerLeg:[0,0,0]},face:{relaxed:.2,happy:0}},
    {t:.15,root:{y:.06},hands:both('out',[-.16,-.105,.041],'open',[1,-.13,.3],'down'),bones:{leftUpperLeg:[-6,0,0],rightUpperLeg:[-25,0,0],leftLowerLeg:[15,0,0],rightLowerLeg:[50,0,0]},face:{relaxed:.5,happy:.3}},
    {t:.35,root:{y:.09},hands:both('out',[-.17,-.066,.07],'open',[1,.12,.3],'down')},{t:.55,root:{y:.06}},{t:.75,root:{y:.09}},
    {t:.88,root:{y:.05},hands:both('out',[-.16,-.105,.041],'open',[1,-.13,.3],'down'),bones:{leftUpperLeg:[-6,0,0],rightUpperLeg:[-25,0,0],leftLowerLeg:[15,0,0],rightLowerLeg:[50,0,0]}},
    {t:1,root:{y:0},hands:release,bones:{leftUpperLeg:[0,0,0],rightUpperLeg:[0,0,0],leftLowerLeg:[0,0,0],rightLowerLeg:[0,0,0]},face:{relaxed:.2,happy:0}},
  ],props:[{kind:'sparkles',hand:'both',from:.1,to:.9}]},

  {name:'pushups',label:'Push-ups',duration:2.2,loop:true,stance:'stand',hold:true,gaze:'own',keys:[
    {t:0,root:{y:-.384,yaw:74},hands:both('floor',[.04,0,0],'open',[.2,0,1],'down'),bones:{hips:[74,0,0],spine:[0,0,0],chest:[0,0,0],upperChest:[0,0,0],neck:[-20,0,0],head:[-28,0,0],leftUpperLeg:[0,0,0],rightUpperLeg:[0,0,0],leftLowerLeg:[0,0,0],rightLowerLeg:[0,0,0]},face:{angry:.2}},
    {t:.5,root:{y:-.449},bones:{hips:[82,0,0]},face:{angry:.35}},
    {t:1,root:{y:-.384},bones:{hips:[74,0,0]},face:{angry:.2}},
  ]},

  {name:'clap',label:'Clapping',duration:2.2,stance:'any',keys:[
    {t:0,hands:release,face:{happy:.3}},
    {t:.15,hands:clap(.106,-.01),face:{happy:.72}},
    {t:0.217,hands:clap(.011,-.025)},
    {t:.24,hands:clap(.011,-.025),bones:{head:[4,0,0]}},
    {t:.34,hands:clap(.092,-.013)},
    {t:0.397,hands:clap(.011,-.02)},
    {t:.42,hands:clap(.011,-.02),bones:{head:[0,0,-3]}},
    {t:.54,hands:clap(.113,-.003)},
    {t:0.597,hands:clap(.011,-.017)},
    {t:.62,hands:clap(.011,-.017),bones:{head:[4,0,-2]}},
    {t:.74,hands:clap(.094,-.007)},
    {t:0.797,hands:clap(.011,-.021)},
    {t:.82,hands:clap(.011,-.021),bones:{head:[1,0,0]}},
    {t:1,hands:release,face:{happy:.26}},
  ]},

  {name:'yawn',label:'Yawning',duration:3.2,stance:'stand',gaze:'own',keys:[
    {t:0,hands:release,bones:{spine:[0,0,0]},face:{aa:0,blink:0,surprised:0}},
    {t:.2,hands:{right:{at:'mouth',offset:[.022,-.055,.022],shape:'open',direction:[-.45,1,0],palm:'back'},left:{at:'up',offset:[.07,-.12,0],shape:'open',direction:[.3,1,0],palm:'front'}}},
    {t:.3,bones:{spine:[-6,0,0]},face:{aa:.9,surprised:.3,blink:.5}},
    {t:.6,face:{aa:.9,blink:.7}},
    {t:.78,hands:{right:{at:'mouth',offset:[.022,-.055,.022],shape:'open',direction:[-.45,1,0],palm:'back'}},face:{aa:0,surprised:0,blink:0}},
    {t:1,hands:release,bones:{spine:[0,0,0]}},
  ]},

  {name:'shrug',label:'Shrugging',duration:1.8,stance:'any',keys:[
    {t:0,hands:release,bones:{leftShoulder:[0,0,0],rightShoulder:[0,0,0],head:[0,0,0]},face:{sad:0,surprised:0}},
    {t:.25,hands:shrug(),bones:{leftShoulder:[0,0,15],rightShoulder:[0,0,-15],head:[0,0,10]},face:{sad:.15,surprised:.35}},
    {t:.75,hands:shrug(),bones:{leftShoulder:[0,0,15],rightShoulder:[0,0,-15],head:[0,0,10]}},
    {t:1,hands:release,bones:{leftShoulder:[0,0,0],rightShoulder:[0,0,0],head:[0,0,0]},face:{sad:0,surprised:0}},
  ]},

  {name:'nod',label:'Nodding',duration:1.4,stance:'any',keys:[
    {t:0,bones:{head:[0,0,0]},face:{happy:.1}},{t:.25,bones:{head:[14,0,0]},face:{happy:.35}},
    {t:.45,bones:{head:[2,0,0]}},{t:.65,bones:{head:[12,0,0]}},{t:1,bones:{head:[0,0,0]},face:{happy:.2}},
  ]},

  {name:'present',label:'Presenting',duration:2.4,stance:'stand',keys:[
    {t:0,hands:{right:null},bones:{head:[0,0,0]},face:{happy:.1}},
    {t:.3,hands:{right:hand('out',[-.18,-.064,.11],'open',[1,.35,.45],'up')},bones:{head:[0,-14,0]},face:{happy:.5}},
    {t:.75,hands:{right:hand('out',[-.18,-.064,.11],'open',[1,.35,.45],'up')},bones:{head:[0,-14,0]}},
    {t:1,hands:{right:null},bones:{head:[0,0,0]},face:{happy:.2}},
  ]},
  {name:'carry',label:'Moving a parcel',duration:4.2,stance:'any',gaze:'own',keys:[
    {t:0,hands:release,root:{yaw:0},bones:{head:[0,0,0],spine:[0,0,0]}},
    {t:.14,hands:carry(-.071,-.062,'open'),root:{yaw:-12},bones:{head:[15,-14,2],spine:[6,-7,2]}},
    {t:.21,hands:carry(-.071,-.062)},
    {t:.37,hands:carry(-.061,.016),bones:{head:[8,-4,0],spine:[-2,-4,1]}},
    {t:.52,hands:carry(0,.028),root:{yaw:1},bones:{head:[12,14,-2],spine:[-2,3,-1]}},
    {t:.67,hands:carry(.065,.009)},
    {t:.79,hands:carry(.072,-.062),root:{yaw:13},bones:{head:[17,10,0],spine:[5,7,-2]}},
    {t:.85,hands:carry(.072,-.062,'open'),face:{happy:.24}},
    {t:1,hands:release,root:{yaw:0},bones:{head:[0,0,0],spine:[0,0,0]}},
  ],props:[{kind:'parcel',from:.12,to:.9}]},

  {name:'point',label:'Pointing to the side',duration:2.8,stance:'any',gaze:'own',keys:[
    {t:0,hands:release,bones:{head:[0,0,0],spine:[0,0,0]}},
    {t:.17,hands:{right:hand('chest',[.14,-.05,.025],'relaxed',[1,.2,.3],'down')},bones:{head:[-3,-21,2]}},
    {t:.32,hands:{right:hand('shoulder',[.25,.024,.075],'point',[1,.1,.22],'down')},bones:{spine:[1,-8,2]}},
    {t:.63,bones:{head:[0,-4,-3]},face:{happy:.24}},
    {t:.78,hands:{right:hand('shoulder',[.24,.005,.085],'point',[1,0,.26],'down')}},
    {t:1,hands:release,bones:{head:[0,0,0],spine:[0,0,0]}},
  ]},

  {name:'wave',label:'Waving hello',duration:2.6,stance:'any',keys:[
    {t:0,hands:release,bones:{head:[0,0,0],spine:[0,0,0]},face:{happy:.08}},
    {t:.2,hands:wave(.123,.5),bones:{head:[-3,-5,-7],spine:[1,0,-3]},face:{happy:.64}},
    {t:.32,hands:wave(.075,-.38)},
    {t:.44,hands:wave(.138,.55)},
    {t:.56,hands:wave(.077,-.36),bones:{head:[2,3,-5]}},
    {t:.68,hands:wave(.128,.46)},
    {t:.79,hands:wave(.095,-.15)},
    {t:1,hands:release,bones:{head:[0,0,0],spine:[0,0,0]},face:{happy:.22}},
  ]},

  // How near she is belongs to where she is (space.ts), so nothing here flies her in or out.
  // Off the ground, after Ene: lying back on nothing, lying on her front, hugging
  // herself, flying with her arms out. Each arrives easily and is never quite still;
  // the springs in motionSprings.mjs add the trailing, the bobbing and the settling.
  {name:'cloud',label:'Lounging on nothing',duration:9,stance:'stand',hold:true,gaze:'viewer',keys:[
    {t:0,root:still,hands:release,bones:onGround,face:{relaxed:.1,happy:0}},
    {t:.06,root:{y:-.015,pitch:5},bones:{...legs([14,26],[8,18]),spine:[5,0,0]}},
    {t:.2,ease:'settle',root:{y:.15,z:.15,yaw:-50,pitch:-47,roll:2},hands:pillow(),bones:{...legs([72,96],[94,38]),spine:[11,0,3]},face:{relaxed:.45,happy:.35}},
    {t:.4,root:{y:.165,z:.16,pitch:-50,roll:-1},bones:{spine:[9,0,-1]}},
    {t:.42,bones:legs([72,96],[94,38])},
    {t:.53,bones:legs([94,42],[70,94])},
    {t:.62,root:{y:.15,pitch:-47,roll:1.5},bones:{spine:[11,0,1]}},
    {t:.72,bones:legs([94,42],[70,94])},
    {t:.82,root:{y:.16,z:.16,yaw:-50,pitch:-49,roll:0},hands:pillow(),bones:{...legs([76,88],[92,50]),spine:[9,0,0]},face:{relaxed:.4,happy:.4}},
    {t:.9,hands:low()},
    {t:.97,root:still,hands:release,bones:{...legs([10,18],[14,24]),spine:[4,0,0]},face:{relaxed:.1,happy:.3}},
    {t:1,bones:onGround},
  ]},

  {name:'cloud-laugh',label:'Rolling about laughing',duration:5.6,stance:'stand',hold:true,gaze:'viewer',keys:[
    {t:0,root:still,hands:release,bones:onGround,face:{happy:.4,aa:0}},
    {t:.08,root:{y:-.01,pitch:9},bones:{...legs([16,28],[10,20]),spine:[12,0,0]},face:{happy:.7,aa:.3}},
    {t:.24,ease:'settle',root:{y:.14,z:.14,yaw:-46,pitch:-44,roll:3},hands:both('belly',[.03,0,.02],'open',[-1,.1,.2],'back'),bones:{...legs([72,84],[50,58]),spine:[11,0,0]},face:{happy:1,aa:.7}},
    {t:.32,root:{y:.17,pitch:-56,roll:-3},bones:{...legs([56,54],[76,90]),spine:[4,0,3]},face:{aa:.35}},
    {t:.41,root:{y:.14,pitch:-42,roll:4},bones:{...legs([78,96],[54,60]),spine:[13,0,-2]},face:{aa:.8}},
    {t:.5,root:{y:.17,pitch:-55,roll:-3},bones:{...legs([54,56],[78,92]),spine:[4,0,3]},face:{aa:.35}},
    {t:.59,root:{y:.14,pitch:-44,roll:3},bones:{...legs([74,92],[56,62]),spine:[12,0,-1]},face:{aa:.7}},
    {t:.7,root:{y:.16,pitch:-51,roll:0},bones:{...legs([60,70],[70,78]),spine:[7,0,0]},face:{aa:.2}},
    {t:.78,root:{z:.14,yaw:-46},hands:both('belly',[.03,0,.02],'open',[-1,.1,.2],'back'),face:{happy:1}},
    {t:.97,root:still,hands:release,bones:{...legs([10,18],[14,24]),spine:[4,0,0]},face:{happy:.6,aa:0}},
    {t:1,bones:onGround,face:{happy:.4}},
  ]},

  {name:'belly',label:'Resting her cheeks in her hands',duration:10,stance:'stand',hold:true,gaze:'viewer',keys:timed([
    {t:0,root:still,hands:release,bones:onGround,face:{relaxed:.1,happy:.1}},
    {t:.05,root:{y:-.01,pitch:-5},bones:{...legs([10,20],[6,14]),spine:[-3,0,0]}},
    {t:.18,ease:'settle',root:{y:.02,z:.14,yaw:-34,pitch:68,roll:1.5},hands:cupped(),bones:{...legs([-6,96],[-6,48],34),spine:[-15,0,3],chest:[-12,0,0]},face:{relaxed:.25,happy:.45}},
    // Let one heel settle before the other lifts. Uneven beats leave a pause.
    {t:.29,bones:{leftLowerLeg:[57,0,0]}},
    {t:.34,bones:{rightLowerLeg:[87,0,0]}},
    {t:.47,bones:{leftLowerLeg:[90,0,0]}},
    {t:.51,bones:{rightLowerLeg:[58,0,0]}},
    {t:.66,bones:{leftLowerLeg:[63,0,0]}},
    {t:.73,bones:{rightLowerLeg:[78,0,0]}},
    {t:.4,root:{y:.035,pitch:67,roll:-1},bones:{spine:[-16.5,0,-1]}},
    {t:.62,root:{y:.022,pitch:69,roll:1.5},bones:{spine:[-15,0,1]},face:{happy:.6}},
    {t:.82,root:{y:.032,z:.15,yaw:-34,pitch:68,roll:0},hands:cupped(),bones:{...legs([-6,80],[-4,62],34),spine:[-17,0,0],chest:[-12,0,0]},face:{relaxed:.3,happy:.45}},
    {t:.97,root:still,hands:release,bones:{...legs([10,22],[14,28]),spine:[2,0,0],chest:[0,0,0]},face:{relaxed:.1,happy:.3}},
    {t:1,bones:onGround},
  ])},

  {name:'wiggle',label:'Hugging herself',duration:6.4,stance:'stand',hold:true,gaze:'viewer',keys:[
    {t:0,root:still,hands:release,bones:{...onGround,hips:[0,0,0],head:[0,0,0]},face:{happy:.3,blink:0}},
    {t:.13,ease:'settle',root:{y:.05,z:.08,yaw:12,pitch:5,roll:4},hands:embrace(),bones:{...legs([18,34],[8,26],30),spine:[6,0,5],hips:[0,0,-8],head:[4,0,10]},face:{happy:.8}},
    ...[0,1,2,3,4,5].map(i=>{const s=i%2?1:-1,big=i<4?1:.6;return {t:.22+i*.09,root:{y:i%2?.05:.065,yaw:12*s*big,roll:4*s*big},bones:{...(i%2?legs([18,36],[8,24],30):legs([8,24],[18,36],30)),spine:[6,0,6*s*big],hips:[0,0,-9*s*big],head:[4,0,11*s*big]},face:{blink:i>0&&i<4?1:0}};}),
    {t:.8,root:{y:.05,z:.08,yaw:0,roll:0},hands:embrace(),bones:{...legs([12,28],[14,30],30),spine:[4,0,0],hips:[0,0,0],head:[2,0,5]},face:{happy:.8}},
    {t:.97,root:still,hands:release,bones:{...legs([6,12],[8,14]),head:[0,0,0]},face:{happy:.4}},
    {t:1,bones:onGround},
  ]},

  {name:'drift',label:'Drifting about',duration:9,stance:'stand',hold:true,gaze:'viewer',keys:[
    {t:0,root:still,hands:release,bones:{...onGround,head:[0,0,0]},face:{relaxed:.1,happy:.1}},
    {t:.06,root:{y:-.015,pitch:4},bones:{...legs([16,30],[12,24]),spine:[5,0,0]},hands:low()},
    {t:.2,ease:'settle',root:{y:.16,z:.09,yaw:-14,pitch:-4,roll:2.5},hands:loose(),bones:{...legs([20,44],[4,30],36),spine:[-3,0,2],head:[-2,0,3]},face:{happy:.5}},
    {t:.4,root:{y:.14,yaw:10,pitch:3,roll:-2},hands:low(),bones:{...legs([6,34],[24,50],36),spine:[3,0,-2],head:[2,0,-3]}},
    // Round to one side, looking back over her shoulder.
    {t:.58,root:{y:.16,z:.11,yaw:46,pitch:5,roll:-3.5},hands:{left:hand('back',[.0,.02,0],'relaxed'),right:hand('back',[.0,.0,0],'relaxed')},bones:{...legs([4,22],[10,62],40),spine:[-5,-10,0],head:[0,0,-8]},face:{happy:.65}},
    {t:.72,root:{y:.15,yaw:43,pitch:4,roll:-2.5},hands:{left:hand('back',[.0,.02,0],'relaxed'),right:hand('back',[.0,.0,0],'relaxed')}},
    {t:.84,root:{y:.1,z:.07,yaw:6,pitch:2,roll:1.5},hands:low(),bones:{...legs([18,36],[8,24],30),spine:[2,0,0],head:[0,0,3]}},
    {t:.97,root:still,hands:release,bones:{...legs([6,12],[8,14]),head:[0,0,0]},face:{happy:.3}},
    {t:1,bones:onGround},
  ]},

  {name:'swim',label:'Swimming through the air',duration:8,stance:'stand',hold:true,gaze:'viewer',keys:[
    {t:0,root:still,hands:release,bones:onGround,face:{happy:.2,surprised:0}},
    {t:.13,ease:'settle',root:{y:.16,z:-0.12,yaw:-14,pitch:10,roll:5},hands:low(),bones:{...legs([26,50],[14,34],30),spine:[4,0,0]}},
    // Arms out like a paper plane, down in a long easy curve.
    {t:.24,hands:{left:bank(.01,-.08).left}},
    {t:.31,root:{y:.1,z:-0.016,yaw:-17,pitch:49,roll:8},hands:bank(.03,-.04),bones:{...legs([-6,16],[-8,30],45),spine:[-9,0,0]},face:{happy:.55}},
    {t:.44,root:{z:0.062,yaw:3,roll:-5},hands:bank(-.052,-.026),bones:legs([-8,34],[-5,14],45)},
    {t:.57,root:{y:-.02,z:0.118,yaw:4,pitch:38,roll:2},hands:both('up',[.12,-.22,.12],'open',[.25,1,.2],'front'),bones:{...legs([-6,20],[-8,52],42),spine:[-11,0,0]},face:{happy:.75,surprised:.15}},
    {t:.69,root:{y:.005,z:0.128,pitch:40,roll:-2},bones:legs([-7,41],[-6,31],39)},
    {t:.79,root:{y:-.01,z:0.122,yaw:-3,pitch:39,roll:1},hands:both('up',[.12,-.22,.12],'open',[.25,1,.2],'front'),bones:{...legs([-6,24],[-8,50],42),spine:[-10,0,0]}},
    {t:.97,root:still,hands:release,bones:{...legs([12,24],[16,28]),spine:[3,0,0]},face:{happy:.5,surprised:0}},
    {t:1,bones:onGround},
  ]},

  {name:'cheer',label:'Cheering',duration:4.4,stance:'stand',hold:true,gaze:'viewer',keys:[
    {t:0,root:still,hands:release,bones:onGround,face:{happy:.5,aa:0}},
    {t:.12,root:{y:-.045,pitch:7},hands:curl(),bones:{...legs([26,50],[26,50]),spine:[12,0,0]},face:{happy:.8}},
    {t:.32,ease:'settle',root:{y:.19,z:.14,yaw:-8,pitch:-6,roll:6},hands:star(),bones:{...legs([10,16],[-10,62],38),spine:[-9,0,3]},face:{happy:1,aa:.4}},
    {t:.48,root:{y:.13,roll:-5,yaw:6},hands:both('up',[.13,-.17,.04],'open',[.6,1,.1],'front'),bones:{...legs([-8,56],[12,20],38),spine:[-3,0,-3]},face:{aa:.15}},
    {t:.63,root:{y:.18,z:.15,yaw:-6,roll:5},hands:star(),bones:{...legs([10,18],[-10,58],38),spine:[-9,0,3]},face:{happy:1,aa:.35}},
    {t:.76,root:{y:.15,pitch:-4,roll:0},hands:star(),bones:{...legs([4,20],[0,40],34),spine:[-5,0,0]},face:{aa:0}},
    {t:.97,root:still,hands:release,bones:{...legs([12,24],[12,24]),spine:[5,0,0]},face:{happy:.6}},
    {t:1,bones:onGround},
  ]},

  {name:'swoop',label:'Waving in flight',duration:5,stance:'stand',hold:true,gaze:'viewer',keys:[
    {t:0,root:still,hands:release,bones:onGround,face:{happy:.3}},
    {t:.08,root:{y:.01,z:-0.019,pitch:-5},bones:{...legs([14,26],[10,20]),spine:[4,0,0]}},
    {t:.27,ease:'settle',root:{x:0,y:.02,z:0.147,pitch:15,roll:11},hands:{left:hand('back',[.02,0,0],'relaxed'),right:hand('forward',[.12,.1,-.09],'open',[.3,1,.2],'front')},bones:{...legs([-4,20],[-8,58],35),spine:[3,0,-4]},face:{happy:.9}},
    {t:.35,hands:{right:hand('forward',[.04,.1,-.09],'open',[-.3,1,.2],'front')}},
    {t:.43,hands:{right:hand('forward',[.13,.1,-.09],'open',[.42,1,.2],'front')}},
    {t:.51,hands:{right:hand('forward',[.04,.1,-.09],'open',[-.3,1,.2],'front')}},
    {t:.6,hands:{right:hand('forward',[.12,.1,-.09],'open',[.35,1,.2],'front')}},
    {t:.76,root:{y:.02,z:0.152,pitch:13,roll:6},hands:{left:hand('back',[.02,0,0],'relaxed'),right:hand('forward',[.12,.09,-.09],'open',[.3,1,.2],'front')},bones:{...legs([-6,40],[-6,36],35),spine:[2,0,-1]},face:{happy:.9}},
    {t:.97,root:still,hands:release,bones:{...onGround,...legs([6,12],[8,14],0)},face:{happy:.4}},
    {t:1,bones:onGround},
  ]},

  {name:'peer',label:'Leaning in to look',duration:5.4,stance:'stand',hold:true,gaze:'viewer',keys:[
    {t:0,root:still,hands:release,bones:{...onGround,head:[0,0,0]},face:{surprised:0,happy:.1}},
    {t:.08,root:{y:.02,pitch:-5},bones:{...legs([12,22],[8,16]),spine:[-3,0,0]}},
    {t:.28,ease:'settle',root:{y:-.13,z:.25,yaw:16,pitch:19,roll:-13},hands:both('back',[.0,.02,0],'relaxed'),bones:{...legs([-6,24],[-10,54],38),spine:[7,0,-3],head:[0,0,-9]},face:{surprised:.35,happy:.2}},
    {t:.46,root:{pitch:21,roll:-15},bones:{head:[2,0,-13]}},
    {t:.62,root:{y:-.11,z:.26,yaw:-15,pitch:18,roll:12},bones:{...legs([-10,56],[-6,26],38),spine:[7,0,3],head:[0,0,12]},face:{surprised:.2}},
    {t:.79,root:{y:-.12,z:.25,yaw:-13,pitch:19,roll:10},hands:both('back',[.0,.02,0],'relaxed'),face:{happy:.45,surprised:.1}},
    {t:.97,root:still,hands:release,bones:{...legs([6,12],[8,14]),spine:[2,0,0],head:[0,0,0]},face:{surprised:0,happy:.3}},
    {t:1,bones:onGround},
  ]},

  {name:'tour',label:'Flying round the room',duration:12,stance:'stand',hold:true,gaze:'viewer',keys:[
    {t:0,root:still,hands:release,bones:onGround,face:{happy:.3}},
    {t:.06,root:{y:-.01,pitch:5},hands:low(),bones:{...legs([16,28],[10,20]),spine:[5,0,0]}},
    // Bank before changing direction. Stagger the extremes on each axis so
    // the whole body never brakes to a stop together at a corner.
    {t:.18,root:{yaw:27,roll:-7},hands:{left:bank(.025,-.04).left}},
    {t:.25,root:{x:.12,pitch:31},hands:bank(.025,-.04)},
    {t:.3,root:{y:.1,z:-0.24},bones:{...legs([-6,16],[-8,32],39),spine:[-8,0,0]},face:{happy:.55}},
    {t:.38,root:{yaw:-28,roll:6},hands:bank(-.06,.015)},
    {t:.48,root:{x:-.09,pitch:36},bones:legs([-8,34],[-5,14],39)},
    {t:.54,root:{y:.1},hands:bank(-.05,-.018)},
    {t:.63,root:{yaw:-6,roll:2},bones:{...legs([-6,24],[-8,45],37),spine:[-5,0,0]}},
    {t:.69,root:{x:-.035,y:-.055,z:0.099,pitch:24},hands:spread(.02),face:{happy:.65}},
    {t:.8,root:{x:0,y:-.04,z:0.093,yaw:0,pitch:16,roll:-2},hands:loose()},
    {t:.97,root:still,hands:release,bones:{...legs([12,24],[16,28]),spine:[3,0,0]},face:{happy:.4}},
    {t:1,bones:onGround},
  ]},
  {name:'scold',label:'Telling you off',duration:5,stance:'any',gaze:'viewer',keys:[
    {t:0,hands:release,bones:{spine:[0,0,0],chest:[0,0,0],head:[0,0,0]},face:{angry:0}},
    {t:.15,hands:{left:fistOnHip(),right:wag(.03,.02)},bones:{spine:[7,0,0],chest:[5,8,0],head:[2,-6,5]},face:{angry:.8}},
    {t:.28,hands:{right:wag(.03,-.04)},bones:{chest:[9,8,0],head:[6,-6,5]}},{t:.39,hands:{right:wag(.03,.02)},bones:{chest:[5,8,0],head:[1,-6,5]}},
    {t:.5,hands:{left:fistOnHip(),right:wag(.03,-.04)},bones:{chest:[9,6,0],head:[5,-4,-3]}},
    {t:.66,hands:{left:shaken(.0),right:shaken(-.03)},bones:{spine:[10,0,0],chest:[7,-2,0],head:[-2,0,-5]},face:{angry:.95}},
    {t:.76,hands:{left:shaken(-.035),right:shaken(.01)},bones:{chest:[9,2,0]}},{t:.86,hands:{left:shaken(.0),right:shaken(-.03)},bones:{chest:[7,-2,0]},face:{angry:.8}},
    {t:1,hands:release,bones:{spine:[0,0,0],chest:[0,0,0],head:[0,0,0]},face:{angry:.2}},
  ]},

  {name:'perch-lean',label:'Leaning out over the edge',duration:8,stance:'any',gaze:'viewer',keys:timed([
    {t:0,hands:release,bones:{spine:[0,0,0],chest:[0,0,0],leftLowerLeg:[0,0,0],rightLowerLeg:[0,0,0]},face:{happy:.1}},
    {t:.16,ease:'settle',hands:both('ledge',[.02,0,0],'grip'),bones:{spine:[14,0,2],chest:[9,0,0],leftLowerLeg:[-32,0,0],rightLowerLeg:[8,0,0]},face:{happy:.55}},
    ...[0,1,2,3,4,5].map(i=>({t:.26+i*.1,bones:i%2?{leftLowerLeg:[-32,0,0],rightLowerLeg:[9,0,0]}:{leftLowerLeg:[9,0,0],rightLowerLeg:[-32,0,0]}})),
    {t:.44,bones:{spine:[16,0,-3]}},
    {t:.7,bones:{spine:[13,0,3]}},
    {t:.8,hands:both('ledge',[.02,0,0],'grip'),bones:{chest:[9,0,0]},face:{happy:.55}},
    {t:1,hands:release,bones:{spine:[0,0,0],chest:[0,0,0],leftLowerLeg:[0,0,0],rightLowerLeg:[0,0,0]},face:{happy:.2}},
  ])},
];

// How she crosses the desktop, timed to native movement (placement/locomotion.rs):
// one long arc that gathers way until about the middle and takes its time arriving.
// Authored travelling to the viewer's right.
const start={t:0,root:still,hands:release,bones:{...onGround,chest:[0,0,0]},face:{happy:.1,relaxed:0,surprised:0}};
const land=[
  {t:.78,bones:{chest:[1,-3,1]},hands:loose()},
  {t:.84,bones:{leftFoot:[23,0,0],rightFoot:[30,0,0]}},
  {t:.89,root:{y:-.008,z:0.006,yaw:5,pitch:2,roll:-1},hands:low(),bones:{...legs([14,26],[20,36],20),spine:[4,0,0]}},
  {t:1,root:still,hands:release,bones:{...onGround,chest:[0,0,0]},face:{happy:.3,relaxed:0,surprised:0}},
];
export const TRAVEL_LIBRARY=[
  // On her front with her arms out, legs trailing.
  {name:'travel-glide',duration:1,gaze:'viewer',keys:[start,
    {t:.12,root:{pitch:-5,yaw:14},bones:{...legs([18,34],[10,22]),spine:[5,0,0]},hands:low()},
    {t:.26,bones:{chest:[-3,6,-2]},hands:bank(-.055,-.12)},
    {t:.4,root:{z:0.051,yaw:37,pitch:45,roll:-5},hands:bank(.015,-.052),bones:{...legs([-6,14],[-8,32],45),spine:[-9,0,0]},face:{happy:.55}},
    {t:.53,bones:{chest:[-2,1,2]}},
    {t:.62,root:{z:0.056,yaw:31,pitch:39,roll:2},hands:bank(-.058,-.035),bones:{...legs([-8,34],[-5,14],45),spine:[-8,0,0]}},
    ...land]},
  // On her back as if carried by the current, hands behind her head.
  {name:'travel-recline',duration:1,gaze:'viewer',keys:[start,
    {t:.12,root:{pitch:4,yaw:-8},bones:{...legs([16,30],[10,20]),spine:[4,0,0]}},
    {t:.25,hands:{right:pillow().right},bones:{chest:[3,-5,2]}},
    {t:.42,root:{z:0.05,yaw:-40,pitch:-38,roll:3},hands:pillow(),bones:{...legs([72,94],[92,40]),spine:[11,0,0]},face:{relaxed:.4,happy:.4}},
    {t:.61,root:{z:0.053,yaw:-35,pitch:-34,roll:-2},hands:pillow(),bones:{...legs([81,67],[80,66]),spine:[9,0,0]}},
    {t:.69,hands:{left:loose().left},bones:{chest:[1,3,-1]}},
    ...land]},
  // Upright, arms low and wide, legs hanging behind.
  {name:'travel-float',duration:1,gaze:'viewer',keys:[start,
    {t:.14,root:{pitch:-3,yaw:10},bones:{...legs([14,28],[8,18]),spine:[4,0,0]}},
    {t:.26,hands:{left:loose().left},bones:{chest:[0,5,-2]}},
    {t:.44,root:{z:0.029,yaw:23,pitch:13,roll:-4},hands:{left:spread(-.03).left,right:loose().right},bones:{...legs([2,30],[-6,54],38),spine:[-5,0,0]},face:{happy:.45}},
    {t:.64,root:{z:0.027,yaw:16,pitch:8,roll:1.5},hands:low(),bones:{...legs([14,44],[2,30],34),spine:[0,0,0]}},
    ...land]},
  // To the work: leaning into it, arms back.
  {name:'travel-dash',duration:1,gaze:'own',keys:[start,
    {t:.16,root:{y:-.01,yaw:14,pitch:-5},hands:low(),bones:{...legs([22,42],[14,30],20),spine:[6,0,0]}},
    {t:.31,bones:{chest:[-3,5,-2]},hands:{right:sweep().right}},
    {t:.5,root:{y:.01,z:0.045,yaw:37,pitch:32,roll:-4},hands:sweep(),bones:{...legs([-4,16],[-8,38],45),spine:[-5,0,0],head:[-14,0,0]},face:{happy:.55}},
    {t:.69,bones:{chest:[0,0,0]},hands:{left:loose().left}},
    {t:.85,root:{y:0,z:0.022,yaw:10,pitch:6,roll:-2},hands:low(),bones:{...legs([18,40],[6,48],34),spine:[3,0,0],head:[0,0,0]}},
    {t:1,root:{y:-.03,z:0.032,yaw:2,pitch:-14,roll:-3},hands:release,bones:{...legs([40,68],[56,42]),spine:[8,0,0],head:[4,10,0]},face:{happy:.35}}]},
];

/** Carried by the pointer: she hangs loose under it, legs folded back. */
export const CARRIED={name:'carried',duration:7.4,loop:true,gaze:'viewer',keys:[
  {t:0,root:{y:0,yaw:-18,pitch:22,roll:1.5},hands:low(),bones:{...legs([4,70],[-8,96],38),spine:[-7,0,2],head:[0,0,4]},face:{happy:.35,surprised:.1}},
  {t:.27,bones:legs([-6,94],[4,68],38)},
  {t:.5,root:{y:0,yaw:-14,pitch:19,roll:-1.5},hands:loose(),bones:{...legs([2,78],[-4,88],38),spine:[-5,0,-1],head:[0,0,-3]}},
  {t:.76,bones:legs([6,66],[-10,98],38)},
]};
/** Falling is more like sinking: arms and hair up, knees loose. */
export const SINKING={name:'sinking',duration:2.6,loop:true,gaze:'viewer',keys:[
  {t:0,root:{y:0,pitch:-9,roll:4},hands:both('up',[.17,-.13,.02],'relaxed',[.6,1,.1],'front'),bones:{...legs([40,58],[22,70],20),spine:[7,0,2]},face:{surprised:.45,happy:0}},
  {t:.5,root:{y:0,pitch:-4,roll:-4},hands:both('up',[.21,-.19,.04],'relaxed',[.75,1,.1],'front'),bones:{...legs([24,72],[42,54],20),spine:[4,0,-2]}},
]};

/** What she does in a place she went to for it (space.ts), for as long as she stays. */
// Each wrist follows its own point on the underside. Keep the shoulders level
// under load while the knees absorb the lift and the landing.
function carryWindow(playful) {
  const palm=()=>hand('target',[0,0,0],'open',[.24,0,.95],'up');
  const support=()=>({left:palm(),right:palm()});
  const ready={hands:loose(),root:{y:0,roll:0},bones:{...legs([8,28],[4,34]),head:[0,0,0]},face:{happy:.2}};
  const keys=[{t:0,...ready},
    {t:.13,hands:both('shoulder',[.15,.018,.08],'open',[.4,.7,.4],'up'),bones:{head:[-12,0,playful?5:1]},face:{surprised:.22}},
    {t:.31,hands:support(),root:{y:-.01},bones:{...legs([23,54],[16,48]),head:[-9,0,0]},face:{surprised:0,happy:.3}}];
  for(let i=0;i<=6;i++){
    const u=i/6, lift=Math.sin(Math.PI*u), kick=Math.sin(Math.PI*u*2);
    keys.push({t:.4+.36*u,hands:support(),root:{y:.012*lift,pitch:-2*lift},
      bones:{...legs([14+lift*19,38+lift*22],[12+lift*5,40+lift*(playful?37:16)]),
        head:[-8+lift*9,(playful?-1:1)*lift*9,kick*(playful?5:2)]},
      face:{happy:.31+lift*(playful?.38:.14)}});
  }
  keys.push({t:.86,hands:both('shoulder',[.13,.03,.1],'open',[.5,.7,.3],'up'),bones:{head:[4,0,playful?-5:1]}},{t:1,...ready});
  return {name:playful?'drive-carry-skip':'drive-carry',duration:4.2,gaze:'own',keys};
}

// Lean around the exposed edge, leaving the hips tucked behind the window.
function sidePeek(edge, playful) {
  const sign=edge==='left'?1:-1;
  const keys=[0,.19,.36,.57,.76,.91].map(t=>{
    const lean=Math.sin(Math.PI*t)**2, turn=sign*lean;
    return {t,root:{roll:turn*(playful?16:11),y:.019*lean},
      hands:playful?cupped():held(),
      bones:{...legs([12,42],[6,55]),spine:[2,0,turn*6],chest:[1,0,turn*4],
        head:[3-lean*6,turn*8,turn*(playful?-8:-4)]},
      face:{happy:.2+lean*(playful?.48:.22),surprised:t===.19?.24:0}};
  });
  return {name:'act-peek-'+edge+(playful?'-shy':''),duration:playful?3.8:4.6,loop:true,gaze:'viewer',keys};
}
export const ACT_LIBRARY=[
  ...['left','right'].flatMap(edge=>[sidePeek(edge,false),sidePeek(edge,true)]),
  {name:'act-peek-shy',duration:4.6,loop:true,gaze:'viewer',keys:[
    {t:0,root:{y:-.035,roll:2},hands:held(),bones:{...legs([6,40],[12,50]),head:[6,0,3]},face:{happy:.16}},
    {t:.28,root:{y:.019,roll:-4},bones:{head:[-3,8,-7]},face:{surprised:.28}},
    {t:.48,root:{y:.03,roll:-2},hands:cupped(),bones:{head:[1,-4,-3]},face:{happy:.54,surprised:0}},
    {t:.66,bones:{head:[4,-7,6]},face:{happy:.62,relaxed:.25}},
    {t:.87,root:{y:-.041,roll:3},hands:held(),bones:{head:[8,0,4]}},
  ]},
  // Up at the glass, looking out at whoever is there.
  {name:'act-close',duration:7.6,loop:true,gaze:'viewer',keys:timed([
    {t:0,root:{y:0,yaw:-6,pitch:14,roll:4},hands:glass(.05),bones:{...legs([-4,30],[-8,60],38),spine:[4,0,-2],head:[0,0,4]},face:{happy:.5}},
    {t:.25,root:{pitch:10,roll:0},bones:legs([-8,56],[-4,34],38)},
    {t:.5,root:{y:.01,yaw:6,pitch:15,roll:-5},hands:{left:hand('forward',[.05,.05,-.1],'open',[.12,1,.18],'front'),right:hand('forward',[.12,.1,-.1],'open',[.4,1,.2],'front')},bones:{...legs([-4,28],[-8,58],38),spine:[4,0,2],head:[0,0,-5]}},
    {t:.6,hands:{right:hand('forward',[.03,.1,-.1],'open',[-.3,1,.2],'front')}},{t:.7,hands:{right:hand('forward',[.12,.1,-.1],'open',[.4,1,.2],'front')}},
    {t:.75,root:{pitch:11,roll:0},bones:legs([-8,60],[-4,30],38)},
    {t:.56,face:{smile:0,happy:.5}},{t:.6,face:{smile:1}},{t:.86,face:{smile:1}},{t:.9,face:{smile:0,happy:.6}},
  ])},
  // Arguing, the way Ene does it: right in your face, finger first.
  {name:'act-scold',duration:4.6,loop:true,gaze:'viewer',keys:timed([
    {t:0,root:{y:0,yaw:8,pitch:20,roll:5},hands:{left:fistOnHip(),right:wag(.03,.02)},bones:{...legs([-6,34],[-10,72],38),spine:[6,0,0],head:[2,0,5]},face:{angry:.8,shout:1,pout:0}},
    {t:.13,root:{pitch:25},hands:{right:wag(.03,-.04)}},{t:.26,root:{pitch:19},hands:{right:wag(.03,.02)}},{t:.39,root:{y:.01,yaw:6,pitch:25,roll:-3},hands:{left:fistOnHip(),right:wag(.03,-.04)},bones:{head:[2,0,-4]}},
    {t:.44,face:{shout:1,pout:0}},{t:.47,face:{shout:0,pout:1}},{t:.6,face:{shout:0,pout:1}},{t:.63,face:{shout:1,pout:0}},
    {t:.58,root:{yaw:-6,pitch:18,roll:-5},hands:{left:shaken(0),right:shaken(-.03)},bones:legs([-10,70],[-6,38],38)},
    {t:.68,root:{pitch:22},hands:{left:shaken(-.035),right:shaken(.01)}},{t:.78,root:{pitch:18,roll:0},hands:{left:shaken(0),right:shaken(-.03)}},
  ])},
  // Too pleased to keep still.
  {name:'act-burst',duration:3.4,loop:true,gaze:'viewer',keys:[
    {t:0,root:{y:.02,yaw:-7,pitch:8,roll:6},hands:star(),bones:{...legs([10,18],[-10,64],38),spine:[-4,0,3],head:[0,0,6]},face:{happy:1,star:1,aa:.35}},
    {t:.25,root:{y:-.03,pitch:14,roll:0},hands:shakenBoth(),bones:{...legs([26,58],[20,64],30),spine:[8,0,0]},face:{aa:.1}},
    {t:.5,root:{y:.02,yaw:7,pitch:8,roll:-6},hands:star(),bones:{...legs([-10,64],[10,18],38),spine:[-4,0,-3],head:[0,0,-6]},face:{happy:1,star:1,aa:.35}},
    {t:.75,root:{y:-.03,pitch:14,roll:0},hands:shakenBoth(),bones:{...legs([20,64],[26,58],30),spine:[8,0,0]},face:{aa:.1}},
  ]},
  // Chin over the edge of a window, hands holding on to it.
  {name:'act-peek',duration:6.2,loop:true,gaze:'viewer',keys:timed([
    {t:0,root:{y:0,yaw:-5,pitch:4,roll:6},hands:held(),bones:{...legs([12,46],[2,62],38),spine:[2,0,3],head:[4,0,9]},face:{happy:.35}},
    {t:.3,root:{y:.02,roll:2},bones:{head:[0,0,3]}},
    {t:.5,root:{y:0,yaw:5,roll:-6},hands:held(),bones:{...legs([2,62],[12,46],38),spine:[2,0,-3],head:[4,0,-9]}},
    {t:.8,root:{y:-.05,roll:0},bones:{head:[6,0,0]}},
    {t:.32,face:{smug:0}},{t:.36,face:{smug:1}},{t:.7,face:{smug:1}},{t:.74,face:{smug:0}},
  ])},
];

/** The stretch of a motion that can be kept up, as fractions of it (`lingers` in motionScript.mjs). */
export const LINGER={cloud:[.22,.8],belly:[.22,.8],drift:[.2,.76],levitate:[.2,.8]};

/** Left in the air with nothing to stand on: she treads it gently until she goes somewhere. */
export const FLOATING={name:'floating',duration:12,loop:true,gaze:'viewer',keys:[
  {t:0,root:{y:.008,yaw:-9,pitch:6,roll:1},hands:low(),bones:{...legs([14,36],[0,50],38),spine:[2,0,1],head:[0,0,2]},face:{happy:.2,relaxed:.15}},
  {t:.27,root:{y:-.008,yaw:-8,pitch:4,roll:0},bones:{...legs([10,46],[4,42],38),spine:[3,0,0]}},
  {t:.52,root:{y:.008,yaw:-6,pitch:6,roll:-1},hands:loose(),bones:{...legs([2,52],[14,36],38),spine:[2,0,-1],head:[0,0,-2]}},
  {t:.77,root:{y:-.008,yaw:-8,pitch:4,roll:0},bones:{...legs([6,44],[8,46],38),spine:[3,0,0]}},
]};

/**
 * Working on another window while Hermes operates it. She hovers with the thing
 * on the viewer's right; other sides are mirrored. The hand is there at .4, where
 * the clock waits, and acts just after (`DRIVE_POISED`).
 */
const at=(offset,shape='point')=>hand('target',offset,shape,[.5,.35,.8],'down');
const hipped=hand('hip',[.02,.02,.05],'relaxed',[-.3,-1,.1]);
// The free arm swings out behind a pull.
const balance=hand('out',[-.18,-.16,.04],'relaxed',[.8,-.5,.3],'down');
const float=[[20,46],[4,66]];
const lean={y:.01,z:.26,yaw:10,pitch:9,roll:-6};
// Between steps she lies back on nothing, so every act starts from there and ends there.
const lounge={root:{x:0,y:-.04,z:.2,yaw:2,pitch:-22,roll:-3},hands:{right:hand('top',[.075,-.045,-.055],'relaxed',[-1,.1,-.2],'front'),left:hand('belly',[.02,.02,.03],'relaxed',[-1,.1,.2],'down')},bones:{...legs([52,84],[74,40]),spine:[12,0,0],head:[6,16,0]},face:{relaxed:.25,happy:.3,surprised:0}};
const go={t:0,...lounge},rest={t:1,...lounge};
const poised=(left,right=hipped,more={})=>[
  {t:.32,root:lean,hands:{left,right},bones:{...legs(...float),spine:[5,0,0],head:[4,14,-4],...more},face:{happy:.35}},
  {t:.4,root:lean,hands:{left,right}}];
const typing={root:{x:0,y:-.03,z:.28,yaw:-12,pitch:3,roll:2},bones:{...legs([74,82],[88,50]),spine:[8,0,0],head:[12,12,0]}};
const scroll=(name,from,to)=>({name,duration:2.2,gaze:'own',keys:[go,...poised(at([.03,from,.06],'open')),
  {t:.54,hands:{left:at([.03,to,.02],'open')},root:{...lean,pitch:12}},
  {t:.65,hands:{left:at([.05,from,.09],'open')},root:{...lean,pitch:9}},
  {t:.79,hands:{left:at([.03,to,.02],'open')},root:{...lean,pitch:12}},rest]});
// The grip stays on the desktop target. Legs trail the pull and recover after release.
function windowAct(kind, playful) {
  if(kind==='carry')return carryWindow(playful);
  const tap=kind==='tap', stretch=kind==='resize';
  const name='drive-'+kind+(playful?'-skip':'');
  const reach=at([0,0,0],tap?'point':'grip');
  const free=playful?fistOnHip():balance;
  const tilt=stretch?-7:7;
  const tuck=playful?legs([42,76],[4,65]):legs([14,44],[6,52]);
  const ready={root:{y:0,z:.08,roll:1},hands:loose(),bones:{...legs([9,35],[3,40]),head:[1,0,1]},face:{happy:.18}};
  return {name,duration:tap?2.6:4.2,gaze:'own',keys:[
    {t:0,...ready},
    {t:.16,root:{y:-.012,roll:3},bones:{head:[5,12,playful?7:2],spine:[3,4,0]},hands:{right:free},face:{surprised:playful?.23:.08}},
    {t:.31,root:{y:.012,yaw:8,roll:-4,pitch:5},hands:{left:at([-.025,.024,.04],tap?'point':'open'),right:free},bones:{...legs([18,38],[5,56]),head:[4,13,-3]}},
    {t:.4,hands:{left:reach,right:free},face:{happy:.32,surprised:0}},
    {t:.52,root:{y:-.005,roll:tilt,pitch:tap?8:-5},bones:{...tuck,head:[tap?8:1,9,-tilt*.6],spine:[2,4,tilt*.5]},hands:{left:reach,right:free},face:{happy:.47}},
    ...(tap?[{t:.56,hands:{left:reach}}]:[]),
    {t:.65,root:{y:.012,roll:tilt*.65,pitch:0},hands:{left:tap?at([-.06,.04,.05],'open'):reach},bones:{head:[-3,6,playful?-8:-3],...legs([13,42],[playful?32:12,62])}},
    {t:.76,hands:{left:tap?low().left:reach},face:{happy:playful?.72:.45,relaxed:.15}},
    {t:.86,root:{y:.01,roll:-2,yaw:2},hands:{left:hand('chest',[.08,.01,.08],'relaxed'),right:loose().right},bones:{head:[4,1,4],spine:[3,0,0]}},
    {t:1,...ready},
  ]};
}
const DRIVES=[
  ...['drag','carry','resize','tap'].flatMap(kind=>[windowAct(kind,false),windowAct(kind,true)]),
  {name:'drive-look',duration:3,gaze:'own',keys:[go,
    {t:.3,root:{y:.02,z:.3,yaw:24,pitch:15,roll:-9},hands:{left:hand('forehead',[.03,.0,.03],'open',[-1,.1,.25],'down'),right:hand('back',[0,.02,0],'relaxed')},bones:{...legs([-4,20],[-8,58],42),spine:[4,8,0],head:[2,16,-6]},face:{surprised:.3,happy:.15}},
    {t:.48,bones:{head:[-6,22,-8]}},
    {t:.7,root:{y:-.01,z:.36,yaw:28,pitch:23,roll:-12},bones:{...legs([-8,54],[-4,22],42),head:[12,18,0]}},
    {t:.82,root:{y:-.01,z:.35,yaw:28,pitch:22,roll:-12},bones:{head:[14,14,3]}},rest]},
  {name:'drive-type',duration:3.2,gaze:'own',props:[{kind:'keyboard',hand:'both',from:.2,to:.94}],keys:timed([go,
    {t:.32,root:typing.root,hands:{left:keys(.05,-.03),right:keys(.05,-.03)},bones:typing.bones,face:{happy:.3}},
    ...Array.from({length:11},(_,i)=>({t:.4+i*.043,hands:{left:keys(.045+.012*(i%3),i%2?-.046:-.024),right:keys(.055-.012*(i%3),i%2?-.024:-.046)}})),
    {t:.6,root:{...typing.root,roll:-2,pitch:5},bones:{head:[14,8,-3]}},
    {t:.87,root:typing.root,hands:{left:keys(.06,-.02),right:keys(.03,-.05)},bones:{...typing.bones,head:[4,16,4]},face:{happy:.6}},rest])},
  scroll('drive-scroll',.13,-.13),
  scroll('drive-scroll-up',-.13,.13),
  {name:'drive-oops',duration:2.6,gaze:'viewer',keys:[go,
    {t:.2,root:{y:.04,z:.2,pitch:-8,roll:4},hands:both('out',[-.1,.04,.06],'open',[.7,.8,.2],'front'),bones:legs([46,76],[22,58]),face:{surprised:.7,happy:0}},
    {t:.42,root:{y:.03,z:.2,pitch:-7,roll:3}},
    {t:.64,root:{y:0,z:.26,pitch:5,roll:-8},hands:{left:hand('top',[.03,-.03,.02],'relaxed',[-.8,.3,-.3],'down'),right:hipped},face:{surprised:.1,relaxed:.4}},
    {t:.84,root:{y:0,z:.26,pitch:4,roll:-7}},rest]},
  // Keeps an eye on it from there.
  {name:'drive-wait',duration:9,loop:true,gaze:'own',keys:[
    {t:0,...lounge},
    {t:.32,root:{y:-.025,z:.22,pitch:-25,roll:2},bones:legs([52,84],[74,40])},
    {t:.44,bones:legs([74,42],[52,84])},
    {t:.58,bones:{head:[2,22,-6]}},
    {t:.82,root:lounge.root,bones:{...legs([74,42],[52,84]),head:[6,16,0]}},
    {t:.94,bones:legs([52,84],[74,40])}]},
];

/** Seen only in her free time; nobody asks for these by name. */
const OWN_TIME=[
  // Something small in one palm, and the other hand busy at it.
  {name:'tinker',label:'Tinkering',duration:8,loop:true,stance:'any',gaze:'own',props:[{kind:'sparkles',hand:'left',from:.7,to:.92}],keys:[
    {t:0,hands:{left:hand('front',[.045,-.02,-.06],'relaxed',[-.5,.35,.6],'up'),right:hand('front',[.03,.05,-.03],'pinch',[-.75,-.3,.4],'down')},bones:{head:[19,5,-3],spine:[6,0,0]},face:{relaxed:.15}},
    {t:.09,hands:{right:hand('front',[.012,.032,-.04],'pinch',[-.75,-.3,.4],'down')}},
    {t:.18,hands:{right:hand('front',[.026,.044,-.03],'pinch',[-.7,-.35,.4],'down')},bones:{head:[21,2,2]}},
    {t:.28,hands:{right:hand('front',[.008,.03,-.045],'pinch',[-.75,-.3,.4],'down')}},
    {t:.4,hands:{right:hand('front',[.03,.05,-.03],'pinch',[-.7,-.35,.4],'down')},bones:{head:[18,7,-5],spine:[5,2,0]}},
    {t:.5,hands:{right:hand('front',[.012,.034,-.042],'pinch',[-.75,-.3,.4],'down')}},
    // Holds it up and has a look.
    {t:.66,hands:{left:hand('front',[.05,.05,-.08],'relaxed',[-.45,.45,.6],'up'),right:hand('front',[.085,.03,-.05],'relaxed',[-.55,.2,.5],'down')},bones:{head:[8,-7,7],spine:[1,-1,0]},face:{happy:.35}},
    {t:.84,hands:{left:hand('front',[.05,.052,-.08],'relaxed',[-.45,.45,.6],'up')},bones:{head:[7,4,-6]},face:{happy:.45}},
  ]},
  // Looked up from what she was doing, found somebody there.
  {name:'caught',label:'Looking up',duration:3,stance:'any',gaze:'viewer',keys:[
    {t:0,hands:release,bones:{head:[0,0,0],spine:[0,0,0]},root:{y:0,pitch:0}},
    {t:.2,hands:both('chest',[.09,.03,.06],'open',[-.1,1,.3],'front'),bones:{head:[-6,0,4],spine:[-4,0,0]},root:{y:.012,pitch:-2},face:{surprised:.5,happy:0}},
    {t:.4,hands:both('chest',[.088,.025,.06],'open',[-.1,1,.3],'front'),bones:{head:[-5,0,5]},root:{y:.01,pitch:-2},face:{surprised:.35}},
    {t:.62,hands:both('chest',[.035,.0,.05],'relaxed',[-.4,.8,.3],'back'),bones:{head:[6,0,-7],spine:[2,0,0]},root:{y:0,pitch:1},face:{surprised:0,happy:.5}},
    {t:.8,bones:{head:[4,0,-6]},face:{happy:.5}},
    {t:1,hands:release,bones:{head:[0,0,0],spine:[0,0,0]},root:{y:0,pitch:0},face:{happy:0}},
  ]},
];
export const OWN_TIME_LIBRARY=OWN_TIME.map(felt);
export const MOTION_LIBRARY=MOTIONS.map(felt),DRIVE_LIBRARY=DRIVES.map(felt);
export const BUILTIN_MOTION_NAMES=MOTION_LIBRARY.map(motion=>motion.name);
