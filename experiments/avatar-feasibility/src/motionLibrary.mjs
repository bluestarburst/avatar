// Built-in motion scripts. Same format an agent writes for `avatar motion play`
// (see motionScript.mjs and the assistant-avatar-motion skill). Hand targets are
// IK anchors, so each motion fits any VRM's proportions.

const hand=(at,offset,shape,direction,palm)=>({at,offset,shape,direction,palm});
const both=(...args)=>({left:hand(...args),right:hand(...args)});
const ponder=(y,shape='grip')=>hand('chin',[.019,y-.006,.015],shape,[-.35,1,.12],'back');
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

export const MOTION_LIBRARY=[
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
    {t:.25,hands:both('up',[-.026,-.09,.03],'open',[0,1,.1],'front'),bones:{spine:[-10,0,0],head:[-15,0,0]},root:{y:.012},face:{relaxed:.6,blink:.8}},
    {t:.5,bones:{spine:[-8,0,-12]}},
    {t:.7,bones:{spine:[-8,0,12]}},
    {t:.85,hands:both('up',[-.026,-.09,.03],'open',[0,1,.1],'front'),bones:{spine:[-6,0,0]},root:{y:.012}},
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
];

export const BUILTIN_MOTION_NAMES=MOTION_LIBRARY.map(motion=>motion.name);
