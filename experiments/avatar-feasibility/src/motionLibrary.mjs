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
// Legs in the air: each side as [thigh, knee], thigh up and knee back in degrees.
const legs=(left,right,feet=25)=>({
  leftUpperLeg:[-left[0],0,0],leftLowerLeg:[left[1],0,0],leftFoot:[feet,0,0],
  rightUpperLeg:[-right[0],0,0],rightLowerLeg:[right[1],0,0],rightFoot:[feet,0,0],
});
const onGround={...legs([0,0],[0,0],0),spine:[0,0,0]};
const still={x:0,y:0,z:0,yaw:0,pitch:0,roll:0};
const pillow=()=>both('top',[.075,-.045,-.055],'relaxed',[-1,.1,-.2],'front');
const reach=()=>both('up',[-.03,.03,.02],'open',[0,1,.1],'front');
const wings=y=>both('out',[-.03,y,.04],'open',[1,.1,.15],'down');
const sweep=()=>both('side',[.1,0,-.1],'open',[.3,-1,-.2],'back');
const star=()=>both('up',[.2,-.12,.03],'open',[.75,1,.1],'front');
const curl=()=>both('front',[.07,-.12,-.06],'fist',[-.3,-.2,.6],'in');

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

  // Off the ground. Each is a burst into a pose she holds, never a steady glide:
  // draw back, get there in about a third of a second, stay, then go.
  {name:'cloud',label:'Lounging on nothing',duration:7,stance:'stand',hold:true,gaze:'viewer',keys:[
    {t:0,root:still,hands:release,bones:onGround,face:{relaxed:.1,happy:0}},
    {t:.05,root:{y:-.05,z:-.15,pitch:14},bones:{...legs([35,60],[35,60]),spine:[8,0,0]}},
    {t:.16,ease:'snap',root:{y:.16,z:.6,yaw:-58,pitch:-58,roll:0},hands:pillow(),bones:{...legs([62,85],[88,38]),spine:[14,0,0]},face:{relaxed:.45,happy:.35}},
    {t:.34,root:{y:.13,z:.64,pitch:-54},bones:legs([62,85],[88,38])},
    {t:.4,ease:'snap',bones:legs([88,34],[62,88])},
    {t:.54,bones:legs([88,34],[62,88])},
    {t:.6,ease:'snap',bones:legs([62,85],[90,28]),root:{y:.17,z:.68,pitch:-60}},
    {t:.82,root:{y:.14,z:.66,yaw:-58,pitch:-56},hands:pillow(),bones:{...legs([62,85],[90,28]),spine:[14,0,0]},face:{relaxed:.4,happy:.4}},
    {t:.94,ease:'snap',root:{x:0,y:.03,z:0,yaw:0,pitch:-360},hands:release,bones:{...legs([25,45],[25,45]),spine:[6,0,0]},face:{relaxed:.1,happy:.3}},
    {t:1,root:{y:0,pitch:-360},bones:onGround},
  ]},

  {name:'cloud-laugh',label:'Rolling about laughing',duration:4.6,stance:'stand',hold:true,gaze:'viewer',keys:[
    {t:0,root:still,hands:release,bones:onGround,face:{happy:.3,aa:0}},
    {t:.06,root:{y:-.05,z:-.12,pitch:12},bones:{...legs([35,60],[35,60]),spine:[14,0,0]},face:{happy:.6}},
    {t:.2,ease:'snap',root:{y:.16,z:.55,yaw:-52,pitch:-52},hands:both('belly',[.03,0,.02],'open',[-1,.1,.2],'back'),bones:{...legs([95,75],[62,50]),spine:[20,0,0]},face:{happy:1,aa:.7}},
    ...[0,1,2,3].flatMap(i=>[
      {t:.3+i*.13,ease:'snap',bones:{...legs([60,30],[98,90]),spine:[10,0,0]},root:{pitch:-60,y:.18},face:{aa:.35}},
      {t:.365+i*.13,ease:'snap',bones:{...legs([98,90],[60,30]),spine:[22,0,0]},root:{pitch:-50,y:.15},face:{aa:.8}},
    ]),
    {t:.8,root:{z:.55,yaw:-52,pitch:-54},hands:both('belly',[.03,0,.02],'open',[-1,.1,.2],'back'),face:{happy:1,aa:.5}},
    {t:.94,ease:'snap',root:{y:.02,z:0,yaw:0,pitch:0},hands:release,bones:{...legs([25,45],[25,45]),spine:[6,0,0]},face:{happy:.6,aa:0}},
    {t:1,root:{y:0},bones:onGround,face:{happy:.4}},
  ]},

  {name:'upside-down',label:'Hanging upside down',duration:6,stance:'stand',hold:true,gaze:'viewer',keys:[
    {t:0,root:still,hands:release,bones:onGround,face:{surprised:0,happy:.2}},
    {t:.06,root:{y:-.06,z:-.2,roll:-14},bones:{...legs([40,75],[40,75]),spine:[10,0,0]},hands:curl()},
    {t:.18,ease:'snap',root:{y:.12,z:.6,roll:180},hands:wings(-.02),bones:{...legs([12,30],[42,88]),spine:[-6,0,0]},face:{happy:.55}},
    {t:.4,root:{y:.09,z:.66},hands:wings(.03)},
    {t:.45,ease:'whip',root:{y:.02,z:1.02},hands:{left:hand('out',[-.03,.03,.04],'open',[1,.1,.15],'down'),right:hand('forward',[.04,.08,-.02],'open',[.1,1,.3],'front')},face:{surprised:.35,happy:.5}},
    {t:.55,hands:{right:hand('forward',[.1,.08,-.02],'open',[.5,1,.3],'front')}},
    {t:.62,hands:{right:hand('forward',[-.01,.08,-.02],'open',[-.3,1,.3],'front')}},
    {t:.69,hands:{right:hand('forward',[.1,.08,-.02],'open',[.5,1,.3],'front')}},
    {t:.8,root:{y:.04,z:1,roll:180},hands:wings(0),bones:{...legs([12,30],[42,88]),spine:[-6,0,0]},face:{surprised:.1,happy:.6}},
    {t:.93,ease:'snap',root:{y:.04,z:0,roll:360},hands:release,bones:{...legs([30,55],[30,55]),spine:[8,0,0]}},
    {t:1,root:{y:0,roll:360},bones:onGround,face:{surprised:0,happy:.3}},
  ]},

  {name:'swim',label:'Swimming up to the screen',duration:5.6,stance:'stand',hold:true,gaze:'viewer',keys:[
    {t:0,root:still,hands:release,bones:onGround,face:{happy:.2,surprised:0}},
    {t:.08,ease:'out',root:{y:.05,z:-1.3,pitch:20},hands:curl(),bones:{...legs([55,95],[55,95]),spine:[12,0,0]}},
    {t:.13,root:{z:-1.4,pitch:35}},
    // First stroke.
    {t:.24,ease:'snap',root:{y:.1,z:-.25,pitch:78,roll:6},hands:reach(),bones:{...legs([-8,8],[-8,14],45),spine:[-8,0,0]},face:{happy:.45}},
    {t:.32,hands:wings(.02),bones:legs([20,55],[20,55],35)},
    {t:.38,ease:'snap',hands:sweep(),bones:legs([-10,5],[-10,5],50),root:{z:.42,pitch:74,roll:-6}},
    {t:.44,hands:reach(),root:{z:.45}},
    {t:.5,hands:wings(.02),bones:legs([22,60],[22,60],35)},
    // Second stroke ends nose to glass.
    {t:.57,ease:'snap',hands:both('up',[.1,-.2,.12],'open',[.15,1,.2],'front'),bones:legs([-8,28],[-8,70],45),root:{y:0,z:1,pitch:58,roll:0},face:{happy:.7,surprised:.25}},
    {t:.8,hands:both('up',[.1,-.2,.12],'open',[.15,1,.2],'front'),bones:{...legs([-8,70],[-8,28],45),spine:[-10,0,0]},root:{y:0,z:1.06,pitch:58,roll:4}},
    {t:.93,ease:'snap',root:{y:.03,z:0,pitch:0,roll:0},hands:release,bones:{...legs([25,45],[25,45]),spine:[4,0,0]},face:{happy:.5,surprised:0}},
    {t:1,root:{y:0},bones:onGround},
  ]},

  {name:'flip',label:'Backflip',duration:2.4,stance:'stand',hold:true,gaze:'viewer',keys:[
    {t:0,root:still,hands:release,bones:onGround,face:{happy:.4}},
    {t:.13,root:{y:-.13,z:-.1,pitch:10},hands:sweep(),bones:{...legs([62,110],[62,110],-20),spine:[22,0,0]}},
    {t:.2,ease:'out',root:{y:.2,z:.2,pitch:-30},hands:reach(),bones:{...legs([0,0],[0,0],45),spine:[-14,0,0]},face:{happy:.7}},
    {t:.34,ease:'linear',root:{y:.42,z:.55,pitch:-230},hands:curl(),bones:{...legs([105,120],[105,120],20),spine:[26,0,0]}},
    {t:.44,ease:'out',root:{y:.36,z:.78,pitch:-360},hands:star(),bones:{...legs([18,12],[-14,40],40),spine:[-8,0,0]},face:{happy:1,aa:.35}},
    {t:.74,root:{y:.32,z:.84,pitch:-360},hands:star(),bones:{...legs([18,12],[-14,40],40),spine:[-8,0,0]},face:{happy:1}},
    {t:.9,ease:'in',root:{y:-.05,z:0,pitch:-360},hands:release,bones:{...legs([32,58],[32,58],-10),spine:[14,0,0]},face:{happy:.7,aa:0}},
    {t:1,root:{y:0,pitch:-360},bones:onGround},
  ]},

  {name:'swoop',label:'Popping up close',duration:3.4,stance:'stand',hold:true,gaze:'viewer',keys:[
    {t:0,root:still,hands:release,bones:onGround,face:{happy:.3,surprised:0}},
    {t:.1,root:{y:-.03,z:-.7,pitch:-8},hands:sweep(),bones:{...legs([28,45],[28,45],0),spine:[8,0,0]}},
    {t:.24,ease:'snap',root:{x:0,y:-.3,z:1.02,pitch:20,roll:9},hands:{left:hand('back',[.02,0,0],'relaxed'),right:hand('forward',[.12,.1,-.09],'open',[.3,1,.2],'front')},bones:{...legs([-6,20],[-10,75],35),spine:[2,0,-4]},face:{happy:.9}},
    {t:.36,hands:{right:hand('forward',[.03,.1,-.09],'open',[-.35,1,.2],'front')}},
    {t:.46,hands:{right:hand('forward',[.13,.1,-.09],'open',[.45,1,.2],'front')}},
    {t:.56,hands:{right:hand('forward',[.03,.1,-.09],'open',[-.35,1,.2],'front')}},
    {t:.66,hands:{right:hand('forward',[.12,.1,-.09],'open',[.4,1,.2],'front')}},
    {t:.76,root:{y:-.29,z:1.06,pitch:20,roll:7},bones:{...legs([-6,20],[-10,75],35),spine:[2,0,-4]},face:{happy:.9}},
    {t:.92,ease:'snap',root:{y:0,z:0,pitch:0,roll:0},hands:release,bones:onGround,face:{happy:.4}},
    {t:1,root:{y:0}},
  ]},

  {name:'perch-lean',label:'Leaning out over the edge',duration:5.4,stance:'any',gaze:'viewer',keys:[
    {t:0,hands:release,bones:{spine:[0,0,0],chest:[0,0,0],leftLowerLeg:[0,0,0],rightLowerLeg:[0,0,0]},face:{happy:.1}},
    {t:.08,hands:both('ledge',[.02,0,0],'grip'),bones:{spine:[-8,0,0]}},
    {t:.2,ease:'snap',hands:both('ledge',[.02,0,0],'grip'),bones:{spine:[17,0,0],chest:[11,0,0],leftLowerLeg:[-38,0,0],rightLowerLeg:[12,0,0]},face:{happy:.6}},
    ...[0,1,2,3].map(i=>({t:.33+i*.12,ease:'snap',bones:i%2?{leftLowerLeg:[-38,0,0],rightLowerLeg:[12,0,0]}:{leftLowerLeg:[12,0,0],rightLowerLeg:[-38,0,0]}})),
    {t:.8,hands:both('ledge',[.02,0,0],'grip'),bones:{spine:[17,0,0],chest:[11,0,0]},face:{happy:.6}},
    {t:.9,ease:'snap',bones:{spine:[-4,0,0],chest:[0,0,0],leftLowerLeg:[0,0,0],rightLowerLeg:[0,0,0]}},
    {t:1,hands:release,bones:{spine:[0,0,0],chest:[0,0,0]},face:{happy:.2}},
  ]},
];

// How she crosses the desktop, timed to native movement (placement/locomotion.rs):
// coil until .10, dash until .30, hang in the air until .66, dash until .86, land.
// Authored travelling to the viewer's right.
const coil=(yaw=30)=>({t:.1,root:{x:0,y:-.05,z:-.4,yaw,pitch:-12,roll:0},hands:curl(),bones:{...legs([48,90],[48,90],10),spine:[16,0,0]},face:{happy:.2}});
const land=(turn={pitch:0,roll:0})=>[
  {t:.94,root:{y:.02,z:0,yaw:0,...turn},bones:{...legs([30,55],[30,55],0),spine:[8,0,0]}},
  {t:1,root:{...still,...turn},hands:release,bones:onGround,face:{happy:.3,relaxed:0,surprised:0}},
];
const start={t:0,root:still,hands:release,bones:onGround,face:{happy:.1,relaxed:0,surprised:0}};
export const TRAVEL_LIBRARY=[
  // Dive at the glass, tread water nose to nose, dart away.
  {name:'travel-swim',duration:1,gaze:'viewer',keys:[start,coil(),
    {t:.3,ease:'snap',root:{y:.02,z:.62,yaw:14,pitch:76,roll:-10},hands:reach(),bones:{...legs([-10,6],[-10,16],50),spine:[-8,0,0]},face:{happy:.6}},
    {t:.42,hands:wings(.03),bones:legs([22,60],[22,60],35)},
    {t:.52,ease:'snap',root:{z:.98,yaw:4,pitch:60,roll:4},hands:both('up',[.11,-.2,.12],'open',[.2,1,.2],'front'),bones:legs([-8,24],[-8,66],45),face:{happy:.8}},
    {t:.66,root:{z:1.02,yaw:4,pitch:60,roll:6},hands:both('up',[.11,-.2,.12],'open',[.2,1,.2],'front'),bones:{...legs([-8,66],[-8,24],45),spine:[-8,0,0]}},
    {t:.7,root:{z:.7,pitch:60},hands:wings(.03)},
    {t:.84,ease:'snap',root:{y:.02,z:-.15,yaw:64,pitch:58,roll:0},hands:sweep(),bones:{...legs([-6,8],[-6,20],50),spine:[-6,0,0]}},
    ...land()]},
  // Throw herself back onto nothing, legs crossed, then somersault down.
  {name:'travel-cloud',duration:1,gaze:'viewer',keys:[start,coil(20),
    {t:.3,ease:'snap',root:{y:.06,z:.5,yaw:-58,pitch:-58},hands:pillow(),bones:{...legs([62,85],[88,38]),spine:[14,0,0]},face:{relaxed:.4,happy:.4}},
    {t:.46,bones:legs([62,85],[88,38])},
    {t:.54,ease:'snap',bones:legs([88,34],[62,88])},
    {t:.66,root:{y:.05,z:.56,yaw:-56,pitch:-54},hands:pillow(),bones:{...legs([88,34],[62,88]),spine:[14,0,0]},face:{relaxed:.4,happy:.4}},
    {t:.84,ease:'out',root:{y:.02,z:.1,yaw:0,pitch:-340},hands:curl(),bones:{...legs([100,115],[100,115],20),spine:[24,0,0]},face:{relaxed:0,happy:.6}},
    ...land({pitch:-360,roll:0})]},
  // Swing over and hang there by nothing at all.
  {name:'travel-upside',duration:1,gaze:'viewer',keys:[start,coil(),
    {t:.3,ease:'snap',root:{y:.05,z:.66,yaw:0,pitch:0,roll:180},hands:wings(-.02),bones:{...legs([12,30],[42,88]),spine:[-6,0,0]},face:{happy:.6}},
    {t:.5,ease:'inOut',root:{z:.92},hands:{left:hand('out',[-.03,.03,.04],'open',[1,.1,.15],'down'),right:hand('forward',[.08,.08,-.02],'open',[.4,1,.3],'front')},face:{surprised:.3}},
    {t:.66,root:{y:.03,z:.95,yaw:0,roll:184},hands:wings(.02),bones:{...legs([12,30],[42,88]),spine:[-6,0,0]},face:{happy:.7,surprised:.1}},
    {t:.84,ease:'snap',root:{y:.02,z:0,yaw:20,roll:360},hands:sweep(),bones:{...legs([30,60],[10,40],40),spine:[4,0,0]}},
    ...land({pitch:0,roll:360})]},
  // Cartwheel out into a star jump.
  {name:'travel-star',duration:1,gaze:'viewer',keys:[start,coil(10),
    {t:.2,ease:'linear',root:{y:.04,z:.2,yaw:0,roll:-210},hands:curl(),bones:{...legs([100,115],[100,115],20),spine:[24,0,0]}},
    {t:.3,ease:'out',root:{y:.05,z:.7,yaw:0,pitch:-6,roll:-360},hands:star(),bones:{...legs([20,10],[-16,42],40),spine:[-8,0,0]},face:{happy:1}},
    {t:.66,root:{y:.05,z:.9,yaw:-6,pitch:4,roll:-354},hands:star(),bones:{...legs([20,10],[-16,42],40),spine:[-8,0,0]},face:{happy:1}},
    {t:.84,ease:'snap',root:{y:.02,z:-.1,yaw:58,pitch:34,roll:-360},hands:sweep(),bones:{...legs([-6,10],[8,36],50),spine:[-4,0,0]},face:{happy:.6}},
    ...land({pitch:0,roll:-360})]},
  // Straight at the work: superhero dive, arms swept back, brakes hard.
  {name:'travel-dash',duration:1,gaze:'own',keys:[start,
    {t:.16,ease:'out',root:{y:-.03,z:-.22,yaw:20,pitch:-14},hands:curl(),bones:{...legs([80,100],[60,100],20),spine:[14,0,0]}},
    {t:.42,ease:'snap',root:{y:.02,z:.4,yaw:56,pitch:62,roll:-6},hands:sweep(),bones:{...legs([-8,8],[-8,30],50),spine:[-6,0,0],head:[-24,0,0]},face:{happy:.7}},
    {t:.7,root:{z:.36,yaw:52,pitch:52,roll:-4},hands:sweep()},
    {t:1,ease:'snap',root:{y:0,z:.05,yaw:0,pitch:0,roll:0},hands:release,bones:{...legs([10,24],[4,40]),spine:[0,0,0],head:[0,0,0]},face:{happy:.4}}]},
  // A short hop still jumps out at the viewer.
  {name:'travel-hop',duration:1,gaze:'viewer',keys:[start,
    {t:.3,ease:'snap',root:{y:0,z:.42,yaw:24,pitch:8,roll:-8},hands:star(),bones:{...legs([30,50],[-18,62],40),spine:[-8,0,0]},face:{happy:.7}},
    {t:.62,root:{z:.36,yaw:24,pitch:14,roll:0},hands:wings(.06),bones:{...legs([42,70],[30,64],30),spine:[4,0,0]}},
    {t:.9,ease:'in',root:{z:0,yaw:0,pitch:0},bones:{...legs([22,30],[22,30],0),spine:[8,0,0]}},
    {t:1,root:still,hands:release,bones:onGround,face:{happy:.4,relaxed:0,surprised:0}}]},
];

/**
 * Working on another window while Hermes operates it. She hovers with the thing
 * on the viewer's right; other sides are mirrored. The hand is there at .4, where
 * the clock waits, and acts just after (`DRIVE_POISED`).
 */
const at=(offset,shape='point')=>hand('target',offset,shape,[.5,.35,.8],'down');
const hipped=hand('hip',[.02,.02,.05],'relaxed',[-.3,-1,.1]);
const float=[[24,48],[6,74]];
const lean={y:.01,z:.3,yaw:10,pitch:12,roll:-9};
// Between steps she lies back on nothing, so every act starts from there and ends there.
const lounge={root:{x:0,y:-.04,z:.2,yaw:2,pitch:-24,roll:-4},hands:{right:hand('top',[.075,-.045,-.055],'relaxed',[-1,.1,-.2],'front'),left:hand('belly',[.02,.02,.03],'relaxed',[-1,.1,.2],'down')},bones:{...legs([52,84],[74,40]),spine:[14,0,0],head:[6,16,0]},face:{relaxed:.25,happy:.3,surprised:0}};
const go={t:0,...lounge},rest={t:1,ease:'snap',...lounge};
const poised=(left,right=hipped,more={})=>[
  {t:.12,root:{z:-.12,pitch:-6}},
  {t:.32,ease:'snap',root:lean,hands:{left,right},bones:{...legs(...float),spine:[6,0,0],head:[4,14,-4],...more},face:{happy:.35}},
  {t:.4,root:lean,hands:{left,right}}];
const typing={root:{x:0,y:-.03,z:.3,yaw:-12,pitch:4,roll:3},bones:{...legs([78,82],[92,46]),spine:[8,0,0],head:[12,12,0]}};
const scroll=(name,from,to)=>({name,duration:1.7,gaze:'own',keys:[go,...poised(at([.03,from,.06],'open')),
  {t:.52,ease:'snap',hands:{left:at([.03,to,.02],'open')},root:{...lean,pitch:16}},
  {t:.62,hands:{left:at([.05,from,.09],'open')}},
  {t:.76,ease:'snap',hands:{left:at([.03,to,.02],'open')}},
  {t:.84,root:lean,hands:{left:at([.03,to,.04],'open')}},rest]});
export const DRIVE_LIBRARY=[
  {name:'drive-look',duration:2.2,gaze:'own',keys:[go,
    {t:.1,root:{z:-.12,pitch:-6}},
    {t:.26,ease:'snap',root:{y:.02,z:.34,yaw:26,pitch:20,roll:-12},hands:{left:hand('forehead',[.03,.0,.03],'open',[-1,.1,.25],'down'),right:hand('back',[0,.02,0],'relaxed')},bones:{...legs([-6,18],[-10,66],45),spine:[4,8,0],head:[2,18,-6]},face:{surprised:.35,happy:.15}},
    {t:.44,bones:{head:[-8,22,-8]}},
    {t:.62,ease:'snap',root:{y:-.02,z:.42,yaw:30,pitch:30,roll:-16},bones:{...legs([-10,60],[-6,20],45),head:[14,20,2]}},
    {t:.84,root:{y:-.02,z:.4,yaw:30,pitch:30,roll:-16},bones:{head:[16,14,4]}},rest]},
  {name:'drive-tap',duration:1.5,gaze:'own',keys:[go,...poised(at([.02,.05,.09])),
    {t:.45,ease:'whip',root:{...lean,z:.2},hands:{left:at([.05,.1,.16])}},
    {t:.5,ease:'snap',root:{...lean,z:.44,pitch:18},hands:{left:at([0,0,0])},face:{happy:.7}},
    {t:.6,hands:{left:at([0,0,0])}},
    {t:.72,ease:'snap',root:{...lean,z:.24,pitch:2},hands:{left:at([.1,.16,.1],'peace')},bones:{...legs([40,80],[-6,30]),spine:[-4,0,0],head:[-4,0,8]}},
    {t:.86,root:{...lean,z:.24,pitch:2},hands:{left:at([.1,.16,.1],'peace')}},rest]},
  {name:'drive-type',duration:2.6,gaze:'own',props:[{kind:'keyboard',hand:'both',from:.2,to:.92}],keys:[go,
    {t:.1,root:{z:-.12,pitch:-6}},
    {t:.28,ease:'snap',root:typing.root,hands:{left:keys(.05,-.03),right:keys(.05,-.03)},bones:typing.bones,face:{happy:.3}},
    ...Array.from({length:11},(_,i)=>({t:.4+i*.045,ease:'inOut',hands:{left:keys(.045+.012*(i%3),i%2?-.05:-.022),right:keys(.055-.012*(i%3),i%2?-.022:-.05)}})),
    {t:.87,root:typing.root,bones:typing.bones},
    {t:.92,ease:'snap',root:typing.root,hands:{left:keys(.06,-.01),right:keys(.02,-.056)},bones:{...typing.bones,head:[4,16,4]},face:{happy:.7}},rest]},
  scroll('drive-scroll',.13,-.13),
  scroll('drive-scroll-up',-.13,.13),
  {name:'drive-drag',duration:1.6,gaze:'own',keys:[go,...poised(at([0,.02,.05],'grip'),at([-.06,-.02,.05],'grip'),{head:[8,10,0]}),
    {t:.5,ease:'snap',root:{...lean,z:.2,pitch:-10,roll:8},hands:{left:at([0,0,.02],'grip'),right:at([-.06,-.03,.03],'grip')},bones:legs([40,50],[52,30])},
    {t:.7,hands:{left:at([0,0,.02],'grip'),right:at([-.06,-.03,.03],'grip')}},
    {t:.82,ease:'snap',hands:{left:at([.06,.12,.1],'open'),right:hipped},face:{happy:.7}},rest]},
  {name:'drive-oops',duration:1.8,gaze:'viewer',keys:[go,
    {t:.14,ease:'snap',root:{y:.05,z:.2,pitch:-10,roll:6},hands:both('out',[-.08,.06,.05],'open',[.7,.8,.2],'front'),bones:legs([50,80],[20,60]),face:{surprised:.8,happy:0}},
    {t:.4,root:{y:.05,z:.2,pitch:-10,roll:6}},
    {t:.56,ease:'snap',root:{y:0,z:.3,pitch:6,roll:-10},hands:{left:hand('top',[.03,-.03,.02],'relaxed',[-.8,.3,-.3],'down'),right:hipped},face:{surprised:.1,relaxed:.4}},
    {t:.86,root:{y:0,z:.3,pitch:6,roll:-10}},rest]},
  // Keeps an eye on it from there.
  {name:'drive-wait',duration:7,loop:true,gaze:'own',keys:[
    {t:0,...lounge},
    {t:.34,root:{y:-.03,z:.22,pitch:-24},bones:legs([52,84],[74,40])},
    {t:.4,ease:'snap',bones:legs([74,40],[52,86])},
    {t:.6,bones:{head:[2,24,-6]}},
    {t:.84,root:lounge.root,bones:{...legs([74,40],[52,86]),head:[6,16,0]}},
    {t:.9,ease:'snap',bones:legs([52,84],[74,40])}]},
];

export const BUILTIN_MOTION_NAMES=MOTION_LIBRARY.map(motion=>motion.name);
