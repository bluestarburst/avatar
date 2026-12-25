import {createMotionRequests} from './motionRequests.js';
import { createStance } from './standing';
import { createFloorRest, measureFlesh } from './lying.js';
import {createLife,framing,type SceneAction,type Observation} from './life.js';
import { sampleReveal, type ReplyEdgeSide } from './performance.js';
import { createActivityMemory, createSupportTracker, fitBody, createBodyDirector, ledgeContact, overlayBudget, trackAnchor, type Anchor } from './embodiment.js';
import { conversationDirector, type reaction } from './conversationDirector.js';
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { VRMLoaderPlugin, VRMUtils, type VRM } from '@pixiv/three-vrm';
import { applyWorldGaze } from './gazePose.js';
import { createCloseCamera } from './closeCamera.js';
import { gazeWeight,cursorNDC,createHoverAttention } from './gaze.mjs';
import { retargetBakedMotion } from './bakedMotion.js';
import { readDefaultAnimations, defaultAnimationCreditsUrl } from './defaultAnimations.js';
import { targetBones, isVRMA, retargetFBX, retargetVRMA, type AnimationKind } from './retarget.js';
import { createLoadFence, sampleMotion, validateModelSize } from './motion.mjs';
import { createAvatarScalePreference } from './chatState.mjs';
import { createAttachedGesture } from './attachedGesture.js';
import {createHairSurfaceOcclusion,type SupportSurface} from './hairSurfaceOcclusion.js';
import {createDrawnLook,type DrawnLook} from './drawnLook.js';
import {createAnimeLook,type AnimeLook} from './animeLook.js';
import {createFaceRig,type FaceRig} from './faceRig.js';
import { createAttachedWaveRig } from './attachedWave.js';
import { createPointingRig } from './pointingPose.js';
import { createMotionLayer, builtinMotion, createTravel, driveMotion, lasting, looseMotion, travelMotion, tripMotion, type MotionLayer, type MotionScript } from './motionLayer.js';
import { createDrive, createDriveMarks, driveAct, TOUCH_INSET, type DriveStep, type Errand } from './driveStage.js';
import { AIR_FLOURISHES, FACES, OWN_MOMENTS, OWN_WORK, activityMotion, airborne, createFlourishes, normalizeMotion, type OwnMoment, type OwnWork } from './motionScript.mjs';
import { personality, moodWeight } from "./personality.js";
import { createTrips, feeling, inPlace, lounging, TRIPS, type TripKind, type TripPlan } from './depth.js';
import { follow, spring } from './motionSprings.mjs';
import { adoptSurprise, approach, autonomousScaleTarget, autonomyEnergy, classifyTouch, createMouth, createSpeechTrack, finishedRun, VISEMES, createBlinker, createExpressionMixer, createIdleTracker, createLookAround, createPanelInertia, createSaccades, EXPRESSIONS } from './liveliness.mjs';

export type AvatarPhase = 'idle' | 'thinking' | 'working' | 'approval' | 'error';
export interface LocomotionState { kind:'ready'|'float'|'dash'|'hover'|'stand'|'fall'|'thrown'|'trip'; facing:number; progress:number; duration:number; /** On a trip through depth: how large she looks, and where on it she is. */ size?:number; stage?:string }
export interface AvatarRenderer {
  /** Activity phase, and the running tool's id while working. */
  update(phase: AvatarPhase, detail?:{toolId?:string|null}): void;
  observeConversation?(id: string | undefined, message?: {messageId:string;text:string;role:string}):void;
  replayReactions?():number;
  wave(): void;
  /** Play a built-in or supplied motion script; throws when the script is unusable. */
  playMotion?(spec:{name?:string;motion?:unknown;seconds?:number}):{name:string;label:string;seconds:number;deferred?:string};
  /** Play an optional retargeted humanoid clip one-shot with standing foot planting active. */
  playNovelClip?(clip:THREE.AnimationClip,options?:{seconds?:number}):{name:string;duration:number}|null;
  stopMotion?():void;
  /** Hermes work it is doing on its own, such as a scheduled exploration. */
  setBackgroundWork?(kind:OwnWork|OwnMoment|null):void;
  /** Whether her window is on screen. Hidden, she rests and draws nothing. */
  setShown?(value:boolean):void;
  setSeated?(seated:boolean):void;
  setPlacement?(kind:number):void;
  setViewport?(rect:{x:number;y:number;width:number;height:number}):void;
  setSupportSurface?(surface:SupportSurface|null):void;
  /** Where the thing Hermes is operating is now, and this page's own screen position. */
  setErrand?(value:Errand|null,panel?:{x:number;y:number}):void;
  /** One step of computer use for her to be seen doing. `shown` is false when she sits it out. */
  drive?(step:DriveStep):{shown:boolean};
  setCursor?(position:{x:number;y:number}|null):void;
  setPointingTarget?(position:{x:number;y:number}|null):void;
  setQuiet?(value:boolean):void;
  typing?():void;
  acknowledgeLayout?():void;
  sceneAction?(action:SceneAction|null):boolean;
  observeWindow?(change:Observation):void;
  sceneActive?():boolean;
  pullReady?():boolean;
  canReachPoint?(point:{x:number;y:number},side?:ReplyEdgeSide):boolean;
  setPerformance?(cue:import('./performance.js').StageCue|null):void;
  /** Interface element it should attend to, such as the approval card. */
  setUiFocus?(position:{x:number;y:number}|null):void;
  /** A click on the avatar: a pat on the head, a poke elsewhere. */
  touch?(point?:{x:number;y:number}|null):void;
  /** Panel position in logical pixels; movement swings hair and clothing. */
  setPanelMotion?(value:{x:number;y:number;dragging:boolean}):void;
  /** Native movement: float, dash, hover, stand, fall, thrown, or ready (standing up to move). */
  setLocomotion?(value:LocomotionState|null):void;
  /** Lip-sync cue from speech playback: live loudness, an envelope, or stop. */
  speak?(cue:unknown):void;
  scaleByWheel?(deltaPixels:number):void;
  loadAnimation?(file:File,kind:AnimationKind):Promise<void>;
  observeGeometry?(listener:()=>void):()=>void;
  geometry?():{placement:number;supportReady:boolean;headReady?:boolean;seatX:number;seatY:number;feetY:number;standX?:number;standY?:number;autonomy?:number;goalX?:number;goalY?:number;standFor?:number;lift?:number;errand?:boolean;aloft?:boolean;through?:boolean;centreX?:number;centreY?:number;trip?:{id:number;kind:TripKind;stay:number;reach:number};hit:{x:number;y:number;width:number;height:number};head?:{x:number;y:number;width:number;height:number}}|undefined;
  loadModel(file: File): Promise<boolean>;
  /** Anime look or the model's own materials. Applies in place, mid-motion. The look is the model's own drawings when it carries them, else shading made from its textures. */
  setAppearance?(value:'drawn'|'model'):void;
  /** What shows now, or undefined when the model has no other look. */
  appearance?():'drawn'|'model'|undefined;
  dispose(): void;
}

/** Swappable bitmap-free presentation renderer; owns no Assistant runtime. */
export function mountAvatarRenderer(host: HTMLElement, onFrame?: (
  canvas: HTMLCanvasElement,
  renderStage: (pixelsWide: number, pixelsHigh: number) => boolean,
) => void): AvatarRenderer {
  host.dataset.animationCredits = defaultAnimationCreditsUrl;
  const renderer = new THREE.WebGLRenderer({ alpha: true, antialias: true, stencil: true });
  renderer.setClearColor(0x000000, 0);
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  host.append(renderer.domElement);
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(30, 1, 0.01, 100);
  scene.add(new THREE.HemisphereLight(0xffffff, 0x748b85, 2.5));
  const light = new THREE.DirectionalLight(0xffefd7, 2);
  light.position.set(2, 3, 3);
  scene.add(light);
  const fence = createLoadFence();
  let phase: AvatarPhase = 'idle';
  let vrm: VRM | undefined;
  let disposed = false;
  let supportSurface:SupportSurface|null=null,hairOcclusion:ReturnType<typeof createHairSurfaceOcclusion>|undefined;
  const bufferSize=new THREE.Vector2();
  let drawn:DrawnLook|null=null,anime:AnimeLook|null=null,faces:FaceRig|undefined,appearance:'drawn'|'model'='drawn';
  try{if(window.localStorage.getItem('assistant.avatar.appearance.v1')==='model')appearance='model';}catch{/* Storage can be unavailable. */}
  const pixelRatio=()=>drawn?.enabled||anime?.enabled?Math.min(2,Math.max(1,Math.sqrt(8300000/Math.max(1,host.clientWidth*host.clientHeight)))):Math.min(window.devicePixelRatio,2);
  const showAppearance=()=>{
    (drawn??anime)?.setEnabled(appearance==='drawn');
    // Drawn lines are thinner than a pixel at desktop size: draw at twice the size and let the page smooth them.
    renderer.setPixelRatio(pixelRatio());
    host.dataset.appearance=(drawn??anime)?.enabled?'drawn':'model';host.dataset.drawnLook=String(Boolean(drawn));};
  let askedFaces:Record<string,number>={};
  const feel=(kind:Parameters<typeof mood.react>[0])=>{mood.react(kind,elapsed);drawn?.react(kind,elapsed);faces?.react(kind,elapsed);};
  const geometryListeners=new Set<()=>void>();
  let headSettlesAt=0,headTransition=false;
  const headChanged=()=>{headSettlesAt=elapsed+.4;headTransition=true;};
  let elapsed = 0;
  let previousTime = 0;
  const rootRest = new THREE.Vector3();
  let plant: ReturnType<typeof createStance>;
  let modelHeight=1;
  const scalePreference=createAvatarScalePreference();
  let scaleSaveTimer:ReturnType<typeof setTimeout>|undefined;
  let developmentModelScale=scalePreference.current;
  host.dataset.modelScale=String(developmentModelScale);
  let cursor:{x:number;y:number}|null=null;
  let pointingTarget:{x:number;y:number}|null=null;
  // Interface it should attend to (an approval card): it looks and turns to it,
  // and points at it briefly when it appears. Guidance pointing takes priority.
  let uiFocus:{x:number;y:number}|null=null,uiFocusAt=-Infinity;
  let quiet=false, typingUntil=0;
  // Hermes working in another window: where it is, held still on the screen while she flies.
  const work=createDrive(),marks=createDriveMarks(host.ownerDocument);
  let errand:Errand|null=null,panel={x:0,y:0},errandSeenAt=-Infinity;
  /** Whether she takes it on herself: not asleep, asked for quiet, or a character who would rather watch. */
  const drives=()=>!quiet&&!reducedMotion.matches&&!staged&&!dragging&&personality.movementEnergy>=.25&&placementKind!==3;
  const errandHere=():Errand|null=>{
    if(!errand)return null;
    const here=(r:{x:number;y:number;width:number;height:number})=>({x:r.x-panel.x,y:r.y-panel.y,width:r.width,height:r.height});
    return {...here(errand),window:errand.window?here(errand.window):null};
  };
  /** Where her hand goes: on a small control's middle, just inside the near end of a wide one. */
  const errandPoint=()=>{
    const r=work.step?errandHere():null,inset=r?Math.min(r.width/2,TOUCH_INSET):0;
    return r&&{x:(locomotion?.facing??1)>0?r.x+inset:r.x+r.width-inset,y:r.y+r.height/2};
  };
  let stageCue: import('./performance.js').StageCue|null=null, beatStart=0;
  const presenting=()=>phase==='idle' && !dragging && !quiet && !staged && !reducedMotion.matches && elapsed>=typingUntil ? stageCue : null;
  const replyLeadSide=(side:ReplyEdgeSide):'left'|'right'|null=>side==='left'?'left':side==='right'?'right':null;
  function projectScreenToArmPlane(screenPoint:{x:number;y:number},handSide:'left'|'right'){
    if(!vrm)return null;
    const bounds=host.getBoundingClientRect();
    const ndc=cursorNDC(screenPoint.x,screenPoint.y,bounds);
    if(!ndc)return null;
    const shoulder=vrm.humanoid.getNormalizedBoneNode(handSide==='left'?'leftUpperArm':'rightUpperArm')
      ??vrm.humanoid.getNormalizedBoneNode('chest')
      ??vrm.humanoid.getNormalizedBoneNode('hips');
    if(!shoulder)return null;
    const h=modelHeight*developmentModelScale*autoScale;
    const z=shoulder.getWorldPosition(new THREE.Vector3()).z+h*.03;
    cursorRay.setFromCamera(new THREE.Vector2(ndc.x,ndc.y),camera);
    return cursorRay.ray.intersectPlane(new THREE.Plane(new THREE.Vector3(0,0,1),-z),new THREE.Vector3());
  }
  function stageTarget(){
    const cue=presenting();
    if(!cue)return null;
    if(cue.reveal){
      const sample=sampleReveal(cue.reveal,performance.now());
      return {...cue,x:sample.point.x,y:sample.point.y};
    }
    if(!cue.pull)return cue;
    const t=Math.min(1,Math.max(0,(elapsed-beatStart-.28)/.62));
    return {...cue,x:cue.x+cue.pull*(1-t*t*(3-2*t))};
  }
  const attendTarget=()=>pointingTarget??(uiFocus&&phase==='approval'?uiFocus:errandPoint()??stageTarget());
  const pointTarget=()=>pointingTarget??(uiFocus&&phase==='approval'&&elapsed-uiFocusAt<2.2?uiFocus:
    stageCue?.reveal ? null :
    elapsed-beatStart>.18 && elapsed-beatStart<1.2+(stageCue?.energy??0) ? stageTarget() : null);
  let pointing:ReturnType<typeof createPointingRig>|undefined;
  const gazeTarget=new THREE.Object3D();scene.add(gazeTarget);
  const cursorRay=new THREE.Raycaster();const targetPlane=new THREE.Plane();
  const headPosition=new THREE.Vector3(),cursorTarget=new THREE.Vector3(),neutralTarget=new THREE.Vector3();
  const hoverAttention=createHoverAttention();
  let pointerHit:{x:number;y:number;width:number;height:number}|undefined;
  let gazeYaw=0,gazePitch=0;
  // Liveliness: natural blinks, eye darts, mood, touch reactions, idle sleep,
  // autonomous standing scale and inertial hair. Presentation-only state.
  const blinker=createBlinker(),saccades=createSaccades(),mood=createExpressionMixer(),idleTracker=createIdleTracker(),inertia=createPanelInertia(),lookAround=createLookAround();
  let sleepWeight=0,dragWeight=0,dragging=false,bodyYaw=0,autoScale=1,hopStart=-Infinity,patStart=-Infinity;
  let lastHead:{x:number;y:number;width:number;height:number}|undefined;
  const pokes:number[]=[];
  const mouth=createMouth(),speech=createSpeechTrack();
  let speechAccent=0;
  const pivotCenter=new THREE.Vector3();let feetOffset=0;
  const springBase=new Map<import('@pixiv/three-vrm').VRMSpringBoneJoint,{dir:THREE.Vector3;power:number}>();
  const springForce=new THREE.Vector3(),springPush=new THREE.Vector3();
  let locomotion:(LocomotionState&{at:number})|null=null,stand:{x:number;y:number}|undefined;
  let squashStart=-Infinity,settledAt=0;
  const axisRotation=new THREE.Quaternion(),parentRotation=new THREE.Quaternion();
  const gazeBones:Array<{node:THREE.Object3D;base:THREE.Quaternion}>=[];
  // Motion scripts: activity poses (thinking, reading, writing, typing, talking),
  // idle flourishes and on-demand motions, with props. See motionLayer.ts.
  let motionLayer:MotionLayer|undefined,toolId:string|null=null,background:OwnWork|null=null;
  const asked=createMotionRequests<{motion:MotionScript;seconds:number}>();
  let requested:{motion:MotionScript;seconds:number;expires:number;own?:boolean;reply?:boolean}|null=null,ownRequest=false,nextAir=0,flourish:{name:string;until:number}|null=null;
  const life=createLife();
  let sceneAction:SceneAction|null=null,sceneStart=0,sceneToken=0,frameId=0;
  let edgeOffset=0,edgeSide=1;
  let framingState:ReturnType<typeof framing>|undefined;
  let gripContact:{sceneToken:number;frameId:number;atMs:number;left?:import('./pointingPose.js').HandContact;right?:import('./pointingPose.js').HandContact}|null=null;
  function clearGripContact(){
    gripContact=null;
    delete host.dataset.gripContact;
  }
  function clearScene(){
    sceneToken++;
    clearGripContact();
    if(!sceneAction)return;
    sceneAction=null;framingState=undefined;
    pointing?.reset();
    applyPivotScale();
    delete host.dataset.sceneAction;
    delete host.dataset.grips;
  }
  const flourishes=createFlourishes();
  const memory=createActivityMemory(), supports=createSupportTracker();
  let screenBounds:typeof pointerHit;
  function interruptActivity(){
    memory.pause(elapsed,flourish,flourish?motionLayer?.offset(flourish.name,elapsed)??0:0);
    flourish=null;
  }
  const director=conversationDirector();
  // A trip through the depth of the screen: asked of native movement, which flies it and reports back.
  const trips=createTrips();
  let trip:(TripPlan&{id:number;at:number;away:boolean;own:boolean;reply:boolean;lounge:MotionScript|undefined})|null=null;
  let tripId=Math.floor(Date.now()/1000)%2**31,tripLeg='',nextTripCue=0,minded=0;
  /** How large she looks, as a logarithm: 0 at her own size. The camera does it, so her hair and clothes never notice. */
  const depth=spring();
  const feels=()=>feeling(personality,{affect:life.state(elapsed).affect,ignored:elapsed-minded});
  const mayTravel=()=>!quiet&&!reducedMotion.matches&&!staged&&!dragging&&!lying&&!work.step;
  function startTrip(plan:TripPlan,{own=true,reply=false}={}){
    const lounges=['cloud','belly','drift'];
    interruptActivity();
    trip={...plan,id:++tripId,at:elapsed,away:false,own,reply,lounge:builtinMotion(lounges[Math.floor(Math.random()*lounges.length)])};
  }
  /** Give up a trip that no longer suits, and act it out in place where native movement does not take it. */
  function minding(){
    if(!trip)return;
    if(!mayTravel()||trip.own&&(sceneAction||stageCue||pointingTarget||elapsed<typingUntil||(trip.reply?phase==='approval'||phase==='error':phase!=='idle'))){trip=null;return;}
    if(locomotion?.kind==='trip')trip.away=true;
    else if(trip.away){trip=null;trips.rest(elapsed,feels());nextAir=elapsed+10;flourishes.rest(elapsed);}
    else if(elapsed-trip.at>4&&locomotion?.kind!=='ready'){
      const motion=builtinMotion(inPlace(trip));
      if(motion&&!requested&&!motionLayer?.request)requested={motion,seconds:motion.duration,expires:elapsed+8,own:trip.own,reply:trip.reply};
      trip=null;trips.rest(elapsed,feels());
    }
  }
  /** The camera of the trip: nearer is larger, and up close her head and shoulders are what shows. */
  const closeness=()=>THREE.MathUtils.smoothstep(depth.x,.35,1.9);
  function aimDepth(on=true){
    camera.zoom=on?Math.exp(depth.x):1;
    // Native movement keeps the middle of the canvas a little below the display's. Taller than that leaves room for, she sinks until her head shows.
    const tall=modelHeight*developmentModelScale*autoScale,pixels=on?host.clientHeight*camera.zoom/(2*restingDistance()*HALF_FOV):0;
    const over=pixels?Math.max(0,.56*tall-.54*(screenBounds?.height??host.clientHeight)/pixels):0;
    camera.position.y=pivotCenter.y+closeness()*over;
    camera.updateProjectionMatrix();
  }
  function stepDepth(delta:number){
    const far=!staged&&locomotion?.kind==='trip'?Math.log(locomotion.size??1):0;
    if(!far&&!depth.x&&!depth.v)return;
    follow(depth,far,3.2,delta,.98);
    if(!far&&Math.abs(depth.x)<5e-4&&Math.abs(depth.v)<5e-3)depth.x=depth.v=0;
    aimDepth();
  }
  const ownerToken = Symbol('avatar-surface');
  const body = createBodyDirector(Math.random, overlayBudget, ownerToken);
  let anchor: Anchor | undefined;
  let ledgeFraction: number | undefined;
  let conversation: string | undefined;
  const bendAxis = new THREE.Vector3(1,0,0);
  const shoulderPoint = new THREE.Vector3();
  function resetBody() {
    clearScene();life.reset();
    stopNovelClip();
    trip=null;memory.reset();supports.reset();typingUntil=0;response=waitingCue=undefined;flourish=null;flourishes.reset();
    requested=null;asked.clear();background=null;stageCue=null;delete host.dataset.replyContact;
    motionLayer?.stop();mood.reset();director.stop();
    body.reset();
    anchor = undefined;
    ledgeFraction = undefined;
    pointing?.reset();
  }
  let response: {name:string; until:number} | undefined;
  // A reaction to a message that landed while the person was still typing or it was landing.
  let waitingCue: {cue:NonNullable<ReturnType<typeof reaction>>; until:number} | undefined;
  let reacted='';
  let speechSince=0;
  function react(cue: ReturnType<typeof reaction>) {
    if (!cue || quiet || reducedMotion.matches || !vrm || dragging || idleTracker.sleeping || requested || motionLayer?.request) return;
    if(cue.face!=='curious'&&waitingCue?.cue!==cue)life.stir(cue.face==='concern'||cue.face==='cross'?-.45:.4,elapsed);
    if(cue.trip&&elapsed>=nextTripCue&&!trip&&!locomotion&&elapsed>=typingUntil&&mayTravel()&&personality.gestureFrequency>0&&feels().energy>.4){
      nextTripCue=elapsed+75;feel(cue.face);waitingCue=undefined;
      startTrip(cue.trip==='burst'?{...TRIPS['come-close'],act:'burst'}:TRIPS[cue.trip],{reply:true});return;
    }
    if (elapsed<typingUntil || locomotion) { waitingCue={cue,until:waitingCue?.cue===cue?waitingCue.until:elapsed+5}; return; }
    waitingCue=undefined;
    feel(cue.face);
    if(cue.air&&airReady(8)&&goAirborne(cue.air,true))return;
    // All of it, not the first two seconds.
    const name=cue.also&&cue.motion===reacted?cue.also:cue.motion,motion=builtinMotion(name);
    reacted=name;
    response={name,until:elapsed+(motion&&!motion.loop?motion.duration:3.2)};
  }
  /** Seconds below which a flight is only a step aside. */
  const SHORT_FLIGHT=2.2;
  const chooseTravel=createTravel();
  let travel:MotionScript|undefined;
  // A close camera for moves in depth. The picture plane through its middle keeps
  // its size and place, so seats, anchors and hit areas stay where they were.
  const HALF_FOV=Math.tan(THREE.MathUtils.degToRad(15)),CLOSE_CAMERA=1.6;
  function restingDistance(){
    const centreZ=modelPivot?.position.z??0;
    return (fitDistance-centreZ)*(host.closest('.assistant-avatar-host')?.classList.contains('avatar-minimal')?3:1);
  }
  const closeCamera=createCloseCamera(camera,()=>({centre:modelPivot?.position.z??0,rest:restingDistance(),closest:CLOSE_CAMERA*modelHeight*developmentModelScale*autoScale}));
  /** Up close its head can leave the screen it is on: slide the body back until it shows. */
  function keepHeadInView(weight:number){
    const view=screenBounds,head=vrm?.humanoid.getNormalizedBoneNode('head');
    if(!view||!head||!vrm||!modelPivot)return;
    vrm.scene.updateMatrixWorld(true);camera.updateMatrixWorld();
    const rect=host.getBoundingClientRect(),world=head.getWorldPosition(new THREE.Vector3());
    const depth=camera.position.z-world.z;if(depth<=0)return;
    const pixels=rect.height/(2*depth*Math.tan(THREE.MathUtils.degToRad(camera.fov/2)));
    const at=world.clone().project(camera),x=rect.x+(at.x+1)*rect.width/2,y=rect.y+(1-at.y)*rect.height/2;
    // The head joint sits at the jaw: hair needs more room on every side than the joint does.
    const room=.2*modelHeight*modelPivot.scale.x*pixels;
    const held=(v:number,low:number,size:number)=>room*2>=size?low+size/2:Math.min(low+size-room,Math.max(low+room,v));
    const shift=new THREE.Vector3((held(x,view.x,view.width)-x)/pixels,(y-held(y,view.y,view.height))/pixels,0).multiplyScalar(weight);
    const move=(by:THREE.Vector3)=>{vrm!.scene.position.add(by.divideScalar(modelPivot!.scale.x).applyQuaternion(modelPivot!.quaternion.clone().invert()));vrm!.scene.updateMatrixWorld(true);};
    if(shift.lengthSq()>=1e-10)move(shift);
    // Her canvas can end in the middle of the screen: she comes a little less close rather than have a hand cut off there.
    const inside={left:rect.x>view.x+1,right:rect.right<view.x+view.width-1,top:rect.y>view.y+1};
    let back=0;
    for(const bone of ['leftMiddleDistal','rightMiddleDistal','leftHand','rightHand'] as const){
      const node=vrm.humanoid.getNormalizedBoneNode(bone);if(!node)continue;
      const p=node.getWorldPosition(new THREE.Vector3()),away=camera.position.z-p.z;if(away<=.05)continue;
      p.project(camera);
      const over=Math.max(inside.right?p.x:0,inside.left?-p.x:0,inside.top?p.y:0)/.9;
      if(over>1)back=Math.max(back,(over-1)*away);
    }
    if(back>0)move(new THREE.Vector3(0,0,-back*weight));
  }
  /** Lively enough to leave the ground, and free to. */
  const airReady=(sooner=0,lively=.5)=>!quiet&&!trip&&!reducedMotion.matches&&!lying&&!dragging&&!staged&&!locomotion&&elapsed>=nextAir-sooner&&!idleTracker.sleeping&&
    personality.movementEnergy>=lively&&personality.expressiveness>=lively&&personality.gestureFrequency>0;
  /** Its own idea, not a request: it gives way and is forgotten if it cannot start soon. */
  function goAirborne(name:string,reply=false){
    const motion=builtinMotion(name);
    if(!motion||requested||motionLayer?.request)return false;
    // A mood sets how long she lies about: not for a few seconds only, unless she cannot keep still.
    const seconds=reply?motion.duration:lasting(motion,lounging(feels())*(.8+.4*Math.random()));
    requested={motion,seconds,expires:elapsed+8,own:true,reply};nextAir=elapsed+seconds+14;flourishes.rest(elapsed+seconds);
    return true;
  }
  function updateGaze(delta:number){
    if(!vrm)return;
    const head=vrm.humanoid.getNormalizedBoneNode('head');const rawHead=vrm.humanoid.getRawBoneNode('head');if(!head||!rawHead)return;
    // Synchronize this frame's animation before measuring the head; never use last frame's raw pose.
    vrm.humanoid.update();vrm.scene.updateMatrixWorld(true);rawHead.getWorldPosition(headPosition);
    const forward=new THREE.Vector3(0,0,vrm.meta.metaVersion==='0'?-1:1).applyQuaternion(head.getWorldQuaternion(new THREE.Quaternion())).normalize();
    // A depth-separated plane towards the screen, independent of avatar display scale; keep it in front of the camera ray.
    const distance=Math.max(.1,(camera.position.z-headPosition.z)*.65);
    const targetZ=headPosition.z+distance;
    neutralTarget.copy(headPosition).addScaledVector(forward,distance);cursorTarget.copy(neutralTarget);
    const attention=hoverAttention.update(cursor,pointerHit,elapsed);
    const attend=attendTarget();
    const focus=attend??cursor;
    const weight=staged?0:attend&&!reducedMotion.matches?1:cursor&&!motionLayer?.gazeOwned?gazeWeight(elapsed,reducedMotion.matches,attention):0;
    if(focus&&weight>0){const ndc=cursorNDC(focus.x,focus.y,host.getBoundingClientRect());if(ndc){cursorRay.setFromCamera(new THREE.Vector2(ndc.x,ndc.y),camera);targetPlane.set(new THREE.Vector3(0,0,1),-targetZ);cursorRay.ray.intersectPlane(targetPlane,cursorTarget);}}
    gazeTarget.position.copy(neutralTarget).lerp(cursorTarget,weight);
    const direction=gazeTarget.position.clone().sub(headPosition).normalize();
    const wrap=(a:number)=>Math.atan2(Math.sin(a),Math.cos(a));
    const targetYaw=THREE.MathUtils.clamp(wrap(Math.atan2(direction.x,direction.z)-Math.atan2(forward.x,forward.z)),-.61,.61);
    // Lower the chin in the hand-at-temple sitting pose; hover gaze takes priority.
    const seatedNeutralPitch=seated && (attachedGesture?.pose?.name??active?.getClip().name)==='unity-PET_SIT_05-sitting' ? THREE.MathUtils.degToRad(-10) : 0;
    const targetPitch=THREE.MathUtils.clamp(Math.asin(THREE.MathUtils.clamp(direction.y,-1,1))-Math.asin(THREE.MathUtils.clamp(forward.y,-1,1))+(seatedNeutralPitch-.3*sleepWeight)*(1-weight),-.38,.38);
    const blend=1-Math.exp(-delta*12);gazeYaw=THREE.MathUtils.lerp(gazeYaw,targetYaw,blend);gazePitch=THREE.MathUtils.lerp(gazePitch,targetPitch,blend);
    const neck=vrm.humanoid.getNormalizedBoneNode('neck');
    for(const [node,fraction] of [[neck,.25],[head,neck ? .75 : 1]] as Array<[THREE.Object3D|null,number]>){if(!node)continue;gazeBones.push({node,base:node.quaternion.clone()});applyWorldGaze(node,gazeYaw*fraction,gazePitch*fraction);}
    if(vrm.lookAt){vrm.humanoid.update();vrm.scene.updateMatrixWorld(true);vrm.lookAt.autoUpdate=false;vrm.lookAt.target=undefined;if(weight>0){vrm.lookAt.lookAt(gazeTarget.position);vrm.lookAt.yaw=THREE.MathUtils.clamp(vrm.lookAt.yaw,-15,15);vrm.lookAt.pitch=THREE.MathUtils.clamp(vrm.lookAt.pitch,-12,12);}else if(!reducedMotion.matches&&sleepWeight<.5){const dart=saccades.sample(elapsed);vrm.lookAt.yaw=dart.yaw;vrm.lookAt.pitch=dart.pitch;}else vrm.lookAt.reset();}
    const screenHead=headPosition.clone().project(camera),rect=host.getBoundingClientRect();
    host.dataset.gaze=weight>0?(pointingTarget?'guidance':attend?'interface':'mouse'):'forward';host.dataset.gazeDetails=JSON.stringify({cursor:focus,head:{x:rect.x+(screenHead.x+1)*rect.width/2,y:rect.y+(1-screenHead.y)*rect.height/2},weight,tracking:hoverAttention.tracking,yaw:gazeYaw,pitch:gazePitch});
  }
  let seated=false;let lying=false;let placementKind=0;
  // Chat stage: the model stands facing its own camera while the desktop
  // placement waits; native placement sees the geometry it last reported.
  let staged=false,desktopPlacement=0;
  let stagedGeometry:ReturnType<NonNullable<AvatarRenderer['geometry']>>;
  let modelPivot:THREE.Group|undefined;let fitDistance=1;let springResetPending=false;
  let idleAlternate=false;let idleSwitchAt=45;
  let poseAlternate=false,poseSwitchAt=Infinity;
  let stableSupport:{x:number;y:number}|undefined;let captureSupportAt=0;
  // Seconds one resting clip takes to give way to the next, and when what it rests on can be measured.
  const BLEND=.7,SETTLED=BLEND+.05;
  let floorRest:ReturnType<typeof createFloorRest>|undefined,floorContacts:THREE.Vector3[]|undefined,lain=0;
  let mixer:THREE.AnimationMixer|undefined;
  let active:THREE.AnimationAction|undefined;
  let novelAction:THREE.AnimationAction|undefined;
  let gestureUntil=0;
  function stopNovelClip(){
    if(!novelAction)return;
    const clip=novelAction.getClip();
    novelAction.stop();
    mixer?.uncacheAction(clip);
    if(active===novelAction)active=undefined;
    novelAction=undefined;
    gestureUntil=0;
    if(vrm&&mixer)chooseAnimation();
  }
  let attachedGesture:ReturnType<typeof createAttachedGesture>|undefined;
  const actions=new Map<AnimationKind,THREE.AnimationAction>();
  const animationBytes=new Map<AnimationKind,ArrayBuffer>();
  const animationSelection=new Map<AnimationKind,number>();
  // One clip gives way to another along a curve that starts and stops gently; three's own blend is a straight line that kicks her at both ends.
  const fades=new Map<THREE.AnimationAction,{from:number;to:number;at:number;seconds:number}>();
  function blend(next:THREE.AnimationAction,previous:THREE.AnimationAction,seconds:number){
    for(const [action,to] of [[previous,0],[next,1]] as const){
      const from=action===next?0:action.getEffectiveWeight();
      action.stopFading();action.setEffectiveWeight(from);fades.set(action,{from,to,at:elapsed,seconds});
    }
  }
  function stepFades(){
    for(const [action,{from,to,at,seconds}] of fades){
      const t=Math.min(1,(elapsed-at)/seconds);
      action.setEffectiveWeight(from+(to-from)*THREE.MathUtils.smootherstep(t,0,1));
      if(t>=1){fades.delete(action);if(!to)action.stop();}
    }
  }
  function chooseAnimation(force?:AnimationKind){
    if(!force&&(lying||seated)&&elapsed>=poseSwitchAt)poseAlternate=!poseAlternate;
    const moving=locomotion&&locomotion.kind!=='ready'?locomotion.kind:null;
    const clipFor=moving==='fall'||moving==='thrown'?'fall':null;
    const kind=force??(clipFor&&actions.has(clipFor)?clipFor:lying?(poseAlternate?'lying-alt':'lying'):seated?(poseAlternate?'sitting-alt':'sitting'):(phase==='thinking'||phase==='working')&&actions.has('thinking')?'thinking':idleAlternate&&actions.has('idle-alt')?'idle-alt':'idle');
    const next=actions.get(kind);
    if(!next){if(active)headChanged();active?.fadeOut(.35);active=undefined;host.dataset.animation='rest';return;}if(active===next)return;
    const resumeTime=kind!=='wave'?attachedGesture?.finish(next):undefined;
    headChanged();
    next.reset().setEffectiveWeight(1).setEffectiveTimeScale(1).play();
    if(resumeTime!==undefined)next.time=resumeTime;
    fades.delete(next);
    // Coming back from a seated wave, the body underneath fades on three's own clock.
    if(active&&resumeTime!==undefined){fades.delete(active);next.crossFadeFrom(active,.35,false);}
    else if(active)blend(next,active,BLEND);
    active=next;
    host.dataset.animation=kind;
    if(kind==='idle'||kind==='idle-alt'){const duration=next.getClip().duration;idleSwitchAt=elapsed+duration*Math.ceil(45/duration);}
    if(resumeTime===undefined&&(kind.startsWith('sitting')||kind.startsWith('lying'))){const duration=next.getClip().duration;poseSwitchAt=elapsed+duration*Math.ceil(90/duration);captureSupportAt=elapsed+SETTLED;}
  }
  function installAnimation(kind:AnimationKind,bytes:ArrayBuffer){
    if(!vrm||!mixer)return;
    if(isVRMA(bytes)){
      const target=vrm;
      void retargetVRMA(bytes,target,kind).then(clip=>{if(vrm===target&&!disposed)installClip(kind,clip);}).catch(error=>{host.dataset.animationError=error instanceof Error?error.message:'This VRMA animation could not load.';});
      return;
    }
    installClip(kind,new Uint8Array(bytes)[0]===123?retargetBakedMotion(bytes,vrm,kind):retargetFBX(bytes,vrm,kind));
  }
  function installClip(kind:AnimationKind,clip:THREE.AnimationClip){
    if(!vrm||!mixer)return;
    const previous=actions.get(kind);if(previous){if(attachedGesture?.invalidate(previous.getClip())){gestureUntil=0;active=undefined;}previous.stop();mixer.uncacheAction(previous.getClip());if(active===previous)active=undefined;}
    if(previous)fades.delete(previous);
    const action=mixer.clipAction(targetBones(clip,vrm.scene));if(kind==='wave'||kind==='celebrate'){action.setLoop(THREE.LoopOnce,1);action.clampWhenFinished=true;}
    actions.set(kind,action);
    chooseAnimation();
  }
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  const bones = new Map<string, { node: THREE.Object3D; rest: THREE.Quaternion }>();

  function scaleProjection() {
    const root=host.closest<HTMLElement>('.assistant-avatar-host');
    if(!root?.classList.contains('avatar-minimal'))return;
    // The fixed canvas reserves the maximum 3x extent. Keep its projection stable
    // while model scale changes, preserving smooth wheel motion at every size.
    closeCamera.settle();
  }

  function resize() {
    const width = Math.max(1, host.clientWidth);
    const height = Math.max(1, host.clientHeight);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    renderer.setPixelRatio(pixelRatio());renderer.setSize(width, height, false);headChanged();stableSupport=undefined;captureSupportAt=elapsed;
  }
  const resizeObserver = new ResizeObserver(resize);
  resizeObserver.observe(host);
  resize();

  // A long lens at chest height and a slow handheld drift. The whole standing
  // figure fits the chat panel's shape at any model scale, with its feet near
  // the bottom edge so it stands on the panel instead of floating.
  const stageCamera = new THREE.PerspectiveCamera(26, 2 / 3, 0.01, 100);
  const viewport = new THREE.Vector4();
  function renderStage(pixelsWide: number, pixelsHigh: number) {
    const canvas = renderer.domElement;
    if (!vrm || canvas.width < pixelsWide || canvas.height < pixelsHigh) return false;
    const height = modelHeight * developmentModelScale * autoScale;
    const feet = pivotCenter.y + developmentModelScale * feetOffset;
    const aspect = pixelsWide / pixelsHigh;
    const tan = Math.tan(THREE.MathUtils.degToRad(13));
    const distance = Math.max(height * 1.14 / (2 * tan), height * .72 / (2 * tan * aspect));
    // A tall panel shows more than the figure: keep the floor margin and put the room above the head.
    const centre = feet - height * .04 + distance * tan;
    const drift = height * .007;
    stageCamera.aspect = aspect;
    stageCamera.near = distance / 50;
    stageCamera.far = distance * 4;
    stageCamera.position.set(pivotCenter.x + drift * Math.sin(elapsed * .37), centre + drift * Math.sin(elapsed * .53), pivotCenter.z + distance);
    stageCamera.lookAt(pivotCenter.x + drift * .5 * Math.sin(elapsed * .29), centre, pivotCenter.z);
    stageCamera.updateProjectionMatrix();
    const ratio = renderer.getPixelRatio();
    renderer.getViewport(viewport);
    try {
      renderer.setViewport(0, (canvas.height - pixelsHigh) / ratio, pixelsWide / ratio, pixelsHigh / ratio);
      renderer.render(scene, stageCamera);
    } finally {
      renderer.setViewport(viewport);
    }
    return true;
  }
  function applyPlacement(kind:number){placementKind=kind;const nextLying=kind===3,nextSeated=kind===1||kind===2;if(lying!==nextLying||seated!==nextSeated){gestureUntil=0;attachedGesture?.cancel();springResetPending=true;poseAlternate=false;poseSwitchAt=Infinity;stableSupport=undefined;captureSupportAt=elapsed+SETTLED;}lying=nextLying;seated=nextSeated;if(seated||lying)bodyYaw=0;applyPivotScale();if(modelPivot)modelPivot.rotation.set(0,bodyYaw,0);scaleProjection();if(elapsed>=gestureUntil)chooseAnimation();}
  function setStage(on: boolean) {
    if (on === staged) return;
    if (on) {
      const desktop = api.geometry?.();
      stagedGeometry = desktop && { ...desktop, autonomy: 0, trip: undefined, through: false };
    }
    staged = on;
    renderer.domElement.style.visibility = on ? 'hidden' : '';
    if (on) {
      locomotion = null; trip = null; host.dataset.locomotion = 'none';
      // Opening chat is attention: wake, stand and face the camera.
      pointing?.reset(); bodyYaw = 0; idleTracker.activity(elapsed);
    } else stagedGeometry = undefined;
    springResetPending = true;
    applyPlacement(on ? 0 : desktopPlacement);
    headChanged();
  }

  function animate(time: number) {
    frameId++;
    const delta = previousTime ? Math.min((time - previousTime) / 1000, 0.05) : 0;
    const activeOwner = overlayBudget.isOwner(ownerToken);
    host.dataset.surfaceRole = activeOwner ? 'active' : 'dormant';
    if (activeOwner) overlayBudget.sample(time, previousTime ? time - previousTime : 0, ownerToken);
    previousTime = time;
    elapsed += delta;
    const stage = Boolean(onFrame && vrm && document.documentElement.dataset.avatarStage);
    if (stage !== staged) setStage(stage);
    if (vrm) {
      for(let i=gazeBones.length-1;i>=0;i--)gazeBones[i].node.quaternion.copy(gazeBones[i].base);gazeBones.length=0;
      pointing?.restore();
      const pose = sampleMotion(phase, elapsed, reducedMotion.matches);
      if(!seated&&phase==='idle'&&elapsed>=gestureUntil&&elapsed>=idleSwitchAt){idleAlternate=!idleAlternate;idleSwitchAt=elapsed+45;}
      if(novelAction&&elapsed>=gestureUntil)stopNovelClip();
      if(elapsed>=gestureUntil)chooseAnimation();
      stepFades();
      if(!reducedMotion.matches)mixer?.update(delta);else if(active){active.time=0;mixer?.update(0);}
      vrm.scene.position.copy(rootRest);
      if (!active && !seated) vrm.scene.position.y += pose.bob;
      if(sceneAction){
        framingState=framing(sceneAction,elapsed-sceneStart);
        if(framingState.done||quiet||dragging||staged||stageCue||pointingTarget||phase!=='idle'||requested||
           motionLayer?.request||(motionLayer?.airborne&&motionLayer.name!=='floating')||reducedMotion.matches||elapsed<typingUntil||document.hidden)clearScene();
      }
      animateLiveliness(delta);
      animateMotion(delta);
      lain=THREE.MathUtils.clamp(lain+(lying?delta:-delta)/BLEND,0,1);
      if(lain>0){
        vrm.scene.updateWorldMatrix(true,true);
        floorContacts=floorRest?.(THREE.MathUtils.smootherstep(lain,0,1),modelHeight*developmentModelScale*autoScale);
      }else floorContacts=undefined;
      const frame=framingState;
      if(frame && modelPivot){
        const h=modelHeight*developmentModelScale*autoScale;
        applyPivotScale();
        modelPivot.position.x+=sceneAction==='peek'?edgeOffset*frame.weight:h*frame.shift;
        modelPivot.rotation.z+=sceneAction==='peek'?edgeSide*frame.lean:frame.lean;
        if(sceneAction==='hang'){
          modelPivot.position.y+=edgeOffset*frame.weight;
          turnBone('leftUpperLeg',bendAxis,.25*frame.weight);
          turnBone('rightUpperLeg',bendAxis,-.12*frame.weight);
          turnBone('leftLowerLeg',bendAxis,-.4*frame.weight);
        }
        if(sceneAction==='pull')turnBone('spine',bendAxis,frame.lean);
      }
      const explicit = Boolean(requested || motionLayer?.request || elapsed < gestureUntil);
      const blocked = reducedMotion.matches || dragging || idleTracker.sleeping || explicit || staged;
      const target = blocked || motionLayer?.occupied ? null : pointTarget();
      const supported = seated && Boolean(supportSurface && stableSupport);
      const beat = body.step({
        now: elapsed, clockMs: time, wallMs:personality.mood ? Date.now() : undefined, style: personality, supported,
        blocked: blocked || quiet || elapsed<typingUntil || lying || Boolean(locomotion && locomotion.kind !== 'ready'),
        busy: phase !== 'idle' || Boolean(sceneAction || stageCue || motionLayer?.name || background || response) ||
          speech.speaking(performance.now()/1000),
        guide: Boolean(pointingTarget), card: Boolean(target && !pointingTarget),
      });
      if (beat.celebrate && !stageCue) celebrate();
      if (presenting() && stageCue && !explicit) {
        // Follow the existing playback envelope without requesting speech.
        const emphasis=Math.sin(Math.min(1,(elapsed-beatStart)/1.4)*Math.PI);
        const accent=Math.min(1,emphasis+.45*speechAccent);
        const expression = stageCue.beat%2 ? 'happy' : 'surprised';
        const manager = vrm.expressionManager;
        manager?.setValue(expression, Math.max(manager.getValue(expression)??0,.42*stageCue.energy*accent));
        turnBone('spine',bendAxis,accent*.07*stageCue.energy);
      }
      if (host.dataset.bodyIntent !== beat.intent) host.dataset.bodyIntent = beat.intent;
      const pull=presenting()?.pull;
      const effort=pull && !explicit && !motionLayer?.occupied ? Math.sin(Math.PI*Math.min(1,Math.max(0,(elapsed-beatStart-.2)/.85))) : 0;
      const recovering=supports.recovering(elapsed);
      const balance=!blocked&&!quiet&&!lying?supports.lean(elapsed):0;
      if(recovering)host.dataset.supportRecovery='active';
      else delete host.dataset.supportRecovery;
      turnBone('spine',bendAxis,beat.lean+balance-.1*effort);
      turnBone('leftLowerLeg',bendAxis,beat.swing);
      turnBone('rightLowerLeg',bendAxis,-beat.swing*.75);

      let pointAt = target;
      const hip = vrm.humanoid.getNormalizedBoneNode('hips');
      const brace = !sceneAction && beat.layers.includes('brace') && !target && !overlayBudget.constrained;
      if (!brace) ledgeFraction = undefined;
      if (brace && hip) {
        const shoulder = vrm.humanoid.getNormalizedBoneNode('rightUpperArm');
        if (shoulder) {
          const rect = host.getBoundingClientRect();
          shoulder.getWorldPosition(shoulderPoint).project(camera);
          const x = rect.x + (1 + shoulderPoint.x)*rect.width/2;
          const side = shoulderPoint.x < hip.getWorldPosition(new THREE.Vector3()).project(camera).x ? -1 : 1;
          const pin = ledgeContact(supportSurface,x,side*rect.width*.045,ledgeFraction);
          ledgeFraction = pin?.fraction;
          pointAt = pin;
        }
      }
      let extent = 0;
      let pointWorld: THREE.Vector3 | null = null;
      if (pointAt && hip) {
        const bounds = host.getBoundingClientRect();
        const ndc = cursorNDC(pointAt.x,pointAt.y,bounds);
        if (ndc) {
          const z = hip.getWorldPosition(new THREE.Vector3()).z;
          if (brace && supportSurface) {
            extent = supportSurface.width/bounds.width * 2*(camera.position.z-z)
              * Math.tan(THREE.MathUtils.degToRad(camera.getEffectiveFOV()/2))*camera.aspect;
          }
          cursorRay.setFromCamera(new THREE.Vector2(ndc.x,ndc.y),camera);
          pointWorld = cursorRay.ray.intersectPlane(new THREE.Plane(new THREE.Vector3(0,0,1),-z),new THREE.Vector3());
        }
      }
      anchor = pointWorld ? trackAnchor(brace ? 'ledge' : pointingTarget ? 'guidance' : 'card',
        pointWorld,extent,elapsed,anchor) : undefined;
      if (blocked) pointing?.reset();
      // Keep virtual pins in stage space for scene grips, or track the shared
      // moving reply edge with the leading hand after gaze turns toward it.
      const revealCue=presenting()?.reveal;
      const revealSample=revealCue ? sampleReveal(revealCue,performance.now()) : null;
      const revealLead=revealCue ? replyLeadSide(revealCue.side) : null;
      const revealPin=revealCue && revealLead && revealSample && !blocked && !recovering && !motionLayer?.occupied && !pointingTarget &&
        revealSample.ageMs>=90 && revealSample.ageMs<=revealCue.delayMs+revealCue.durationMs+220
        ? projectScreenToArmPlane(revealSample.point,revealLead) : null;
      const revealReachable=Boolean(revealLead && revealPin && pointing?.canReach(revealLead,revealPin));
      const hold=!blocked && !motionLayer?.occupied && !pointingTarget && (Boolean(frame?.grip) || revealReachable);
      if(hold && pointing){
        if(frame?.grip){
          delete host.dataset.replyContact;
          const h=modelHeight*developmentModelScale*autoScale;
          const hang=sceneAction==='hang';
          const slide=frame ? .13*(1-frame.draw) : 0;
          const center=vrm.humanoid.getNormalizedBoneNode('chest')?.getWorldPosition(new THREE.Vector3())??pivotCenter.clone();
          center.x=pivotCenter.x+h*slide;
          center.y=hang?pivotCenter.y+h*.54+edgeOffset*(frame?.weight??0):center.y;
          center.z+=h*(hang ? .03 : .16);
          const left=center.clone(),right=center.clone();
          left.x+=h*.115;right.x-=h*.115;
          const age=elapsed-sceneStart;
          const held=pointing.grip(age>.14?{left,right}:{right},delta,frame?.weight??1);
          host.dataset.grips=String(held);
          const contacts=pointing.contacts();
          gripContact={sceneToken,frameId,atMs:performance.now(),left:contacts.left,right:contacts.right};
          host.dataset.gripContact=JSON.stringify({
            left:contacts.left?{error:+contacts.left.error.toFixed(5),armLength:+contacts.left.armLength.toFixed(5),ratio:+contacts.left.ratio.toFixed(5),inContact:contacts.left.inContact}:null,
            right:contacts.right?{error:+contacts.right.error.toFixed(5),armLength:+contacts.right.armLength.toFixed(5),ratio:+contacts.right.ratio.toFixed(5),inContact:contacts.right.inContact}:null,
          });
        }else if(revealCue && revealSample && revealLead && revealPin){
          clearGripContact();
          const held=pointing.grip({[revealLead]:revealPin},delta,1);
          host.dataset.grips=String(held);
          const c=pointing.contacts()[revealLead];
          host.dataset.replyContact=JSON.stringify({
            contact:revealCue.contact,side:revealLead,ageMs:Math.round(revealSample.ageMs),
            progress:+revealSample.progress.toFixed(4),
            point:{x:+revealSample.point.x.toFixed(1),y:+revealSample.point.y.toFixed(1)},
            error:c?+c.error.toFixed(5):null,armLength:c?+c.armLength.toFixed(5):null,
            ratio:c?+c.ratio.toFixed(5):null,inContact:Boolean(c?.inContact),
          });
        }
      }else{
        clearGripContact();
        delete host.dataset.grips;
        if(revealCue && revealSample && revealSample.ageMs>=90 && !revealReachable)host.dataset.replyContact='unreachable';
        else delete host.dataset.replyContact;
      }
      const gesture=hold?undefined:pointing?.update(anchor ? pointWorld : null,delta,{
        reducedMotion:reducedMotion.matches, contact:anchor?.id==='ledge',
        pose:attachedGesture?.pose?.name??active?.getClip().name,
      });
      host.dataset.pointing=gesture?.supported && !brace?'active':'inactive';
      const contact = anchor?.id ?? 'none';
      if (host.dataset.bodyAnchor !== contact) host.dataset.bodyAnchor = contact;
      if(gesture)host.dataset.pointingDetails=JSON.stringify({side:gesture.side,weight:gesture.weight});
      updateGaze(delta);
      if(springResetPending){vrm.scene.updateWorldMatrix(true,true);vrm.humanoid.update();vrm.springBoneManager?.reset();springResetPending=false;}
      const facing={phase,asked:askedFaces,sleeping:idleTracker.sleeping,dragging,speaking:speech.speaking(performance.now()/1000),scene:sceneAction,yaw:vrm.lookAt?.yaw??0,pitch:vrm.lookAt?.pitch??0};
      const mixing=drawn?.enabled?undefined:faces;
      if(drawn?.enabled)host.dataset.face=drawn.update(elapsed,facing);
      else if(mixing)host.dataset.face=mixing.update(elapsed,delta,facing);
      vrm.update(delta);
      drawn?.settle();mixing?.settle();
      anime?.face(mixing?.blush??0,mixing?.open??1,mixing?.parted??0);
      host.dataset.legAngle=String(vrm.humanoid.getNormalizedBoneNode('leftUpperLeg')?.quaternion.x??0);
    }
    const canvasBounds=renderer.domElement.getBoundingClientRect();
    hairOcclusion?.update(seated?supportSurface:null,canvasBounds,renderer.getDrawingBufferSize(bufferSize));
    if (staged) onFrame?.(renderer.domElement, renderStage);
    // The desktop canvas is hidden while staged; skip drawing it.
    else renderer.render(scene, camera);
    if(vrm&&headTransition){for(const listener of geometryListeners)listener();if(elapsed>=headSettlesAt)headTransition=false;}
  }
  function startWave(){
    const action=actions.get('wave');if(!action){host.dataset.animationError='Choose a Wave FBX from the tray.';return;}
    if((seated||lying)&&active&&attachedGesture){
      try {fades.delete(active);active=attachedGesture.start(active,action);host.dataset.animation='wave';headChanged();}
      catch(error){host.dataset.animationError=error instanceof Error?error.message:'Waving unavailable.';return;}
    }else {if(active===action)action.reset().play();else chooseAnimation('wave');}
    gestureUntil=elapsed+action.getClip().duration;
  }
  /** A finished run: a cheer clip when the slot is filled, else she cheers in the air. */
  function celebrate(){
    feel('cheer');
    if(reducedMotion.matches||seated||lying||locomotion)return;
    const action=actions.get('celebrate');
    if(action&&elapsed>=gestureUntil){if(active===action)action.reset().play();else chooseAnimation('celebrate');gestureUntil=elapsed+action.getClip().duration;return;}
    goAirborne('cheer',true);
  }
  /** Scale about the feet so a standing avatar grows in place instead of sinking;
   * a landing squashes it briefly about the same point. */
  let seatOffset=0;
  function applyPivotScale(){
    if(!modelPivot)return;
    const base=developmentModelScale,t=elapsed-squashStart;
    const squash=!reducedMotion.matches&&t>=0&&t<.5?Math.sin(Math.PI*t/.5)*.045:0;
    const vertical=autoScale*(1-squash),across=autoScale*(1+squash*.5);
    modelPivot.scale.set(base*across,base*vertical,base*across);
    // Resting, scale changes pivot at what touches the edge instead of lifting off it.
    const pivot=seated||lying?seatOffset:feetOffset;
    modelPivot.position.set(pivotCenter.x,pivotCenter.y+base*pivot*(1-vertical),pivotCenter.z);
  }
  /** Where a scripted hand meets the desktop: the edge it sits on, or the pointer. */
  function touchPoint(kind:'ledge'|'cursor'|'target',near:THREE.Vector3){
    const bounds=host.getBoundingClientRect(),z=near.z;
    const at=near.clone().project(camera),x=bounds.x+(1+at.x)*bounds.width/2;
    let point=kind==='cursor'?cursor:kind==='target'?errandPoint():null;
    if(kind==='ledge'){
      if(!seated||!supportSurface)return null;
      point={x:THREE.MathUtils.clamp(x,supportSurface.x,supportSurface.x+supportSurface.width),y:supportSurface.y};
    }
    const ndc=point&&cursorNDC(point.x,point.y,bounds);
    if(!ndc)return null;
    cursorRay.setFromCamera(new THREE.Vector2(ndc.x,ndc.y),camera);
    return cursorRay.ray.intersectPlane(new THREE.Plane(new THREE.Vector3(0,0,1),-z),new THREE.Vector3());
  }
  /** Rotate a bone about a world axis over its animated pose; restored next frame. */
  function turnBone(name:import('@pixiv/three-vrm').VRMHumanBoneName,axis:THREE.Vector3,angle:number){
    const node=vrm?.humanoid.getNormalizedBoneNode(name);if(!node||Math.abs(angle)<1e-4)return;
    if(!gazeBones.some(entry=>entry.node===node))gazeBones.push({node,base:node.quaternion.clone()});
    if(node.parent)node.parent.getWorldQuaternion(parentRotation);else parentRotation.identity();
    axisRotation.setFromAxisAngle(axis,angle);
    node.quaternion.premultiply(parentRotation.clone().invert().multiply(axisRotation).multiply(parentRotation)).normalize();
  }
  /** Liveliness layer: runs after the mixer, before gaze, so gaze keeps priority. */
  function animateLiveliness(delta:number){
    if(!vrm)return;
    const motion=!reducedMotion.matches,standing=!seated&&!lying;
    idleTracker.observe(cursor,elapsed);
    const rest=idleTracker.update(phase,elapsed);
    if(rest.woke){feel('wake');if(standing&&motion&&elapsed>=gestureUntil&&actions.has('wave'))startWave();}
    sleepWeight=approach(sleepWeight,rest.sleeping?1:0,delta,rest.sleeping?.8:4);
    dragWeight=approach(dragWeight,dragging&&motion?1:0,delta,6);
    host.dataset.sleeping=String(rest.sleeping);
    if(active&&elapsed>=gestureUntil)active.setEffectiveTimeScale(1-.45*sleepWeight);
    // Blinks, sleep closure and mood.
    vrm.expressionManager?.setValue('blink',Math.max(motion?blinker.sample(elapsed):0,sleepWeight));
    const weights=mood.sample(phase,elapsed,delta,{sleeping:rest.sleeping,dragging});
    const showMood=motion&&phase==='idle'&&!rest.sleeping&&!dragging&&!speech.speaking(performance.now()/1000);
    const now=Date.now();
    for(const name of EXPRESSIONS)vrm.expressionManager?.setValue(name,Math.max(weights[name],showMood?moodWeight(name,now):0));
    // Lip sync from speech loudness; a speaking avatar stays awake.
    const loudness=speech.level(performance.now()/1000);
    speechAccent=approach(speechAccent,loudness,delta,8);
    if(showMood && !quiet && !sceneAction){
      const mood=life.state(elapsed);
      const face=mood.affect<0?'sad':'happy';
      const mix=Math.abs(mood.affect)*personality.expressiveness*.34;
      if(mix>.01)vrm.expressionManager?.setValue(face,Math.max(mix,vrm.expressionManager.getValue(face)??0));
    }
    const shapes=mouth.sample(loudness,delta);
    for(const name of VISEMES)vrm.expressionManager?.setValue(name,shapes[name]);
    host.dataset.mouth=Math.max(...VISEMES.map(name=>shapes[name])).toFixed(2);
    const speaking=speech.speaking(performance.now()/1000);
    if(speaking)idleTracker.activity(elapsed);
    // Body turns toward what it attends to, and looks around on its own while idle.
    let yawTarget=0;
    const moving=locomotion&&locomotion.kind!=='ready'?locomotion:null;
    const focus=staged?null:attendTarget()??(hoverAttention.tracking?cursor:null);
    const roam=lookAround.sample(elapsed,motion&&!quiet&&elapsed>=typingUntil&&standing&&!focus&&phase==='idle'&&!rest.sleeping&&!dragging);
    if(motion&&standing&&!rest.sleeping&&!dragging)yawTarget=focus&&pointerHit?THREE.MathUtils.clamp((focus.x-(pointerHit.x+pointerHit.width/2))/400,-1,1)*(pointTarget()?.85:.45):roam;
    // Moving: turn a little towards where it goes; the travel motion does the rest.
    if(motion&&moving)yawTarget=moving.facing*(moving.kind==='fall'||moving.kind==='thrown'?.45:moving.kind==='hover'&&work.step?.3:0);
    bodyYaw=approach(bodyYaw,yawTarget,delta,moving?4:3);
    if(modelPivot){modelPivot.rotation.set(0,bodyYaw,0);}
    // Autonomous size: lean in for decisions and attention, only while standing free.
    const ceiling=3/Math.max(developmentModelScale,1e-3);
    const preferred=motion&&standing&&!quiet?Math.min(ceiling,presenting()?.wide ? 1+.55*personality.expressiveness : autonomousScaleTarget(phase,{sleeping:rest.sleeping,attention:hoverAttention.tracking,dragging,moving:Boolean(locomotion),speaking})):1;
    const scaleTarget=motion&&!quiet&&!staged&&!dragging&&!lying&&!moving &&
      (seated || presenting()?.wide) ? fitBody(preferred,autoScale,pointerHit,seated?supportSurface:null,screenBounds) : preferred;
    const nextScale=approach(autoScale,scaleTarget,delta,2.2);
    const squashing=elapsed-squashStart<.6;
    if(Math.abs(nextScale-autoScale)>.001||squashing){autoScale=nextScale;applyPivotScale();headChanged();}
    host.dataset.autoScale=autoScale.toFixed(3);
    // Poke hop while standing.
    const hopT=elapsed-hopStart;
    const hop=motion&&standing&&!locomotion&&hopT>=0&&hopT<.55?Math.sin(Math.PI*hopT/.55)**2*.03*modelHeight:0;
    vrm.scene.position.y+=hop;
    // Procedural bones; restored before the next mixer update.
    const bone=(name:import('@pixiv/three-vrm').VRMHumanBoneName)=>vrm?.humanoid.getNormalizedBoneNode(name)??null;
    const patT=elapsed-patStart;
    if(motion&&patT>=0&&patT<1.6){
      const head=bone('head');
      if(head){const envelope=Math.sin(Math.PI*Math.min(1,patT/1.6));gazeBones.push({node:head,base:head.quaternion.clone()});head.rotateZ(.2*envelope);head.rotateX(.08*envelope*Math.sin(patT*9));}
    }
    if(dragWeight>.01&&!standing){
      for(const [name,sign] of [['leftUpperLeg',1],['rightUpperLeg',-1]] as const){
        const leg=bone(name);if(!leg)continue;
        gazeBones.push({node:leg,base:leg.quaternion.clone()});
        leg.rotateX(Math.sin(elapsed*5)*.22*sign*dragWeight);
      }
    }
    // Spring bones feel the panel's movement as an inertial push.
    if(springBase.size){
      const push=motion?inertia.sample(delta):{x:0,y:0};
      const strength=.6*developmentModelScale;
      springPush.set(push.x*strength,-push.y*strength,0);
      for(const [joint,base] of springBase){
        springForce.copy(base.dir).multiplyScalar(base.power).add(springPush);
        const power=springForce.length();
        joint.settings.gravityPower=power;
        if(power>1e-6)joint.settings.gravityDir.copy(springForce).divideScalar(power);
      }
    }
  }
  /** Motion scripts: a requested motion, else what the activity calls for, else
   * an idle flourish now and then. Runs after liveliness so it can override mood. */
  function animateMotion(delta:number){
    if(!vrm||!motionLayer)return;
    const activeOwner = overlayBudget.isOwner(ownerToken);
    if (!activeOwner) {
      director.stop();
      motionLayer.play(null,elapsed,'activity');
      const result=motionLayer.apply(elapsed,delta);
      host.dataset.motion=motionLayer.name??'none';
      return;
    }
    const mine=requested?requested.own:ownRequest;
    if (phase !== 'idle' || ((requested || motionLayer.request) && !mine) || dragging) director.stop();
    else if (!requested && !motionLayer.request) react(director.take(elapsed));
    const standing=!seated&&!lying;
    const allowed=(m:MotionScript|undefined):m is MotionScript=>Boolean(m)&&!reducedMotion.matches&&!lying&&!dragging&&(m!.stance!=='stand'||standing);
    // Keep a deferred request for up to ten minutes. Once handed off,
    // only the layer owns playback time, including fades and one-shot ends.
    if(requested&&elapsed>=requested.expires)requested=null;
    if(!requested&&!motionLayer.request){const next=asked.next();if(next)requested={...next,expires:elapsed+600};}
    const playing=motionLayer.request,fits:boolean=allowed(playing);
    if(playing&&!fits){
      // Sat down under it: she gets up for it again rather than dropping it.
      if(!ownRequest&&!requested&&!dragging&&!lying&&!reducedMotion.matches)requested={motion:playing,seconds:playing.loop?motionLayer.remaining(elapsed):lasting(playing,motionLayer.remaining(elapsed)),expires:elapsed+600};
      motionLayer.stop();
    }
    minding();
    // Its own idea gives way to work; a reaction to what was just said comes before thinking it over.
    if(requested?.own&&(quiet||dragging||(requested.reply?phase==='approval'||phase==='error':phase!=='idle')))requested=null;
    if(waitingCue){if(elapsed>=waitingCue.until)waitingCue=undefined;else if(elapsed>=typingUntil&&!locomotion)react(waitingCue.cue);}
    // Crossing the desktop: the pose follows native movement's own clock.
    // Working in another window: poise, act and wait beside it.
    const act=work.step&&driveAct(work.step),there=standing&&locomotion?.kind==='hover'&&Boolean(act)&&!motionLayer.request;
    const oops=work.step?.stage==='failed',doing=act?driveMotion(oops?'drive-oops':act.motion,locomotion?.facing??1,work.serial):undefined;
    work.tick(elapsed,delta,doing?.duration??1,there,phase==='thinking'||phase==='working'||phase==='approval');
    if(work.step&&there&&doing){
      interruptActivity();requested=null;asked.clear();travel=undefined;
      motionLayer.play(null,elapsed,'travel');
      motionLayer.play(work.clock<1?doing:driveMotion('drive-wait',locomotion?.facing??1)!,elapsed,'drive');
      motionLayer.scrub(work.clock*doing.duration,'drive');
      host.dataset.drive=work.clock<1?work.step.stage:'wait';
      return finish();
    }
    motionLayer.play(null,elapsed,'drive');delete host.dataset.drive;
    const flying=!reducedMotion.matches&&standing&&(locomotion?.kind==='float'||locomotion?.kind==='dash')?locomotion:null;
    // Nothing under it and nowhere it is going: held by the pointer, or sinking to the next edge.
    const loose=reducedMotion.matches||!standing||staged?undefined:dragging?looseMotion('carried'):(locomotion?.kind==='fall'||locomotion?.kind==='thrown')&&!actions.has('fall')?looseMotion('sinking'):undefined;
    // Through the depth of the screen: how she gets there, and what she does when she is there.
    const away=!reducedMotion.matches&&standing&&!staged&&!dragging&&!requested&&!motionLayer.request&&locomotion?.kind==='trip'?locomotion:null;
    if(away){
      interruptActivity();
      const {stage,facing}=away,leg=`${stage}:${facing}`,through=away.progress+(elapsed-away.at)/Math.max(.1,away.duration);
      const act=trip?.act==='lounge'?'close':trip?.act??'close';
      const going=stage==='back'||(stage==='far'||stage==='mid')&&through<1;
      if(going){
        if(tripLeg!==leg||!travel)travel=chooseTravel(facing,away.duration<SHORT_FLIGHT);
        if(travel){motionLayer.play(travel,elapsed,'travel');motionLayer.scrub(Math.min(1,through)*travel.duration);}
      }else{
        const there=stage==='near'?tripMotion(act):stage==='behind'||stage==='beside'?tripMotion('peek'):
          stage==='far'&&trip?.kind==='far'&&trip.lounge?trip.lounge:looseMotion('floating');
        if(there)motionLayer.play(there,elapsed,'travel',there.loop?undefined:lasting(there,(trip?.stay??0)+10));
      }
      tripLeg=leg;
      return finish();
    }
    if(flying){
      travel??=flying.kind==='float'?chooseTravel(flying.facing,flying.duration<SHORT_FLIGHT):travelMotion('travel-dash',flying.facing);
      if(travel){
        motionLayer.play(travel,elapsed,'travel');
        motionLayer.scrub(Math.min(1,Math.max(0,flying.progress+(elapsed-flying.at)/Math.max(.1,flying.duration)))*travel.duration);
      }
    }else {travel=undefined;motionLayer.play(loose??null,elapsed,'travel');}
    if(flying||loose)interruptActivity();
    // Just touched down: her seat is not known yet, and a standing motion would be cut off by it.
    else if(requested&&allowed(requested.motion)&&locomotion?.kind!=='ready'&&(locomotion||elapsed>=settledAt)){
      ownRequest=Boolean(requested.own);
      motionLayer.play(requested.motion,elapsed,'request',requested.seconds);
      requested=null;
    }else if(!motionLayer.request){
      const speaking=speech.speaking(performance.now()/1000);
      if(!speaking)speechSince=elapsed;
      let name=activityMotion({phase,toolId,speaking,spoken:elapsed-speechSince,seated,lying,sleeping:idleTracker.sleeping,background});
      if (response && elapsed >= response.until) response=undefined;
      if (response && phase==='idle' && !locomotion && !idleTracker.sleeping && !background) name=response.name;
      if(name==='think'&&phase!=='idle'&&actions.has('thinking'))name=null;
      let offset=0;
      if(quiet||dragging||idleTracker.sleeping||reducedMotion.matches||lying||phase==='approval'||phase==='error'){
        memory.reset();flourish=null;
      }else if(sceneAction||elapsed<typingUntil||stageCue||name||phase!=='idle'||(locomotion&&locomotion.kind!=='ready')||pointingTarget||work.step)interruptActivity();
      else {
        if(flourish&&elapsed>=flourish.until)flourish=null;
        const resume=!flourish && memory.resume(elapsed);
        if(resume&&allowed(builtinMotion(resume.name))){
          flourish=resume;offset=resume.offset;
        }
        const idle=!flourish&&!memory.waiting&&!trip&&personality.gestureFrequency>0&&mayTravel();
        const plan=idle?trips.pick(elapsed,feels()):null;
        if(plan){startTrip(plan);return finish();}
        if(!flourish&&!memory.waiting&&!trip){
          const energy=autonomyEnergy(phase,{reducedMotion:reducedMotion.matches,sleeping:idleTracker.sleeping,dragging,speaking:false});
          const suggestion=flourishes.pick(elapsed,{seated,lively:airReady(),floats:airReady(0,.2),boredom:feels().boredom,expressive:personality.expressiveness>.8&&personality.movementEnergy>.7,energy:Math.min(1,energy*2*personality.gestureFrequency),sleepy:false});
          // Lying about in the air is a thing to do in itself, not a stand-in for its usual pastime.
          const pick=!suggestion?null:AIR_FLOURISHES.includes(suggestion)&&life.state(elapsed).patience<=.4?suggestion:life.choose(suggestion,personality,elapsed);
          const m=pick?builtinMotion(pick):undefined;
          if(pick&&m?.stance==='stand'&&AIR_FLOURISHES.includes(pick)){goAirborne(pick);return;}
          if(pick&&m&&allowed(m))flourish={name:pick,until:elapsed+(m.loop?m.duration*2:m.duration)};
        }
        name=flourish?.name??null;
      }
      const m=name?builtinMotion(name):undefined;
      // Put down in mid-air: nothing is under her feet, so she does not stand there as if it were.
      const adrift=!name&&standing&&placementKind===0&&!locomotion&&!staged&&!reducedMotion.matches&&!sceneAction&&!stageCue&&!pointingTarget;
      motionLayer.play(allowed(m)?m:adrift?looseMotion('floating'):null,elapsed,'activity',undefined,offset);
    }
    finish();
    function finish(){
    if(!vrm||!motionLayer)return;
    const grounded = standing && !dragging && dragWeight < .01 && !sceneAction &&
      (!locomotion || locomotion.kind==='ready') && elapsed-hopStart>.55 &&
      elapsed-squashStart>.6;
    // The window carries it: the body and its limbs feel that as well as their own moves.
    const tall=Math.max(60,host.clientHeight*modelHeight*developmentModelScale*autoScale/(2*restingDistance()*HALF_FOV));
    const carried=inertia.velocity();
    const result=motionLayer.apply(elapsed,delta,plant,{x:carried.x/tall,y:-carried.y/tall},grounded);
    // In the chat another camera draws her: the desktop's lens and screen edges are not hers there.
    stepDepth(delta);
    closeCamera.lean(staged?0:Math.max(result.lens,.95*closeness()));
    if(result.lens&&!staged&&!depth.x&&motionLayer.source!=='drive')keepHeadInView(result.lens);
    if(result.weight>0&&vrm.expressionManager)for(const [name,value] of Object.entries(result.face)){const current=vrm.expressionManager.getValue(name)??0;vrm.expressionManager.setValue(name,current+(value-current)*result.weight);}
    askedFaces={};
    for(const name of FACES)if(result.face[name])askedFaces[name]=result.face[name]*result.weight;
    host.dataset.motion=motionLayer.name??'none';
    host.dataset.trip=trip?`${trip.kind}:${locomotion?.stage??'asked'}`:'none';
    marks.update(work,errandHere(),elapsed,phase==='approval'&&work.step?.stage==='aim',locomotion?.facing??1,locomotion?.kind==='hover');
    }
  }
  let shown=true;
  function visibility() {
    const hidden=document.hidden||!shown;
    if(hidden){overlayBudget.deactivate(ownerToken);resetBody();}
    else overlayBudget.activate(ownerToken);
    previousTime = 0;
    renderer.setAnimationLoop(hidden ? null : animate);
  }
  document.addEventListener('visibilitychange', visibility);
  visibility();

  const api: AvatarRenderer = {
    observeGeometry(listener){geometryListeners.add(listener);return()=>geometryListeners.delete(listener);},
    observeConversation(id,message){if(conversation!==id){conversation=id;resetBody();}const cue=director.observe(id,message,elapsed);if(cue&&message?.role==='user')typingUntil=Math.min(typingUntil,elapsed);if(message?.role==='user')minded=elapsed;react(cue);},
    replayReactions(){return phase==='idle' && !reducedMotion.matches ? director.replay(elapsed) : 0;},
    update(next,detail) { const previous=phase;phase = next;
      if(next!=='idle')minded=elapsed;
      if(next!==previous){
        if(next==='working'||next==='error')life.event(next,elapsed);
        else if(finishedRun(previous,next))life.event('result',elapsed);
      }
      toolId=next==='working'&&typeof detail?.toolId==='string'?detail.toolId:null;if(vrm&&!response&&finishedRun(previous,next))body.finish(elapsed);if(elapsed>=gestureUntil)chooseAnimation(); },
    wave: startWave,
    playMotion(spec){
      const motion=spec.motion!==undefined?normalizeMotion(spec.motion):builtinMotion(String(spec.name??''));
      if(!motion)throw new Error(`There is no built-in motion named "${String(spec.name??'')}".`);
      const seconds=typeof spec.seconds==='number'&&Number.isFinite(spec.seconds)?lasting(motion,Math.min(120,Math.max(.5,spec.seconds))):motion.loop?Math.max(8,motion.duration*2):motion.duration;
      // She is hidden here or on another computer, which plays it from the reply. Nothing waits to play late.
      if(!shown)return {name:motion.name,label:motion.label,seconds};
      if(reducedMotion.matches)throw new Error('Nothing moved: this computer is set to reduce motion.');
      const plan=spec.motion===undefined&&Object.hasOwn(TRIPS,motion.name)?TRIPS[motion.name]:undefined;
      // Somewhere to go rather than something to do.
      if(plan&&mayTravel()&&!motionLayer?.request&&!requested&&!trip){
        const stay=typeof spec.seconds==='number'&&Number.isFinite(spec.seconds)?Math.min(60,Math.max(1,spec.seconds)):plan.stay;
        clearScene();memory.reset();response=waitingCue=undefined;director.stop();idleTracker.activity(elapsed);
        startTrip({...plan,stay},{own:false});
        return {name:motion.name,label:motion.label,seconds:stay+4};
      }
      const now=asked.ask({motion,seconds},elapsed,requested?!requested.own:Boolean(motionLayer?.request)&&!ownRequest);
      memory.reset();response=waitingCue=undefined;director.stop();if(now)requested={...now,expires:elapsed+600};flourish=null;idleTracker.activity(elapsed);
      const deferred=motion.stance==='stand'&&(lying||(seated&&(quiet||placementKind===0)))?'This motion needs it standing. It will wait up to ten minutes.':undefined;
      return {name:motion.name,label:motion.label,seconds,...(deferred?{deferred}:{})};
    },
    playNovelClip(clip,options){
      if(!vrm||!mixer||reducedMotion.matches||quiet||dragging||lying||staged)return null;
      stopNovelClip();
      clearScene();
      interruptActivity();
      director.stop();response=undefined;
      const duration=Math.min(30,Math.max(.2,options?.seconds??clip.duration));
      const action=mixer.clipAction(clip);
      action.setLoop(THREE.LoopOnce,1);
      action.clampWhenFinished=true;
      action.reset().setEffectiveWeight(1).setEffectiveTimeScale(1).play();
      if(active)blend(action,active,.4);
      active=action;
      novelAction=action;
      gestureUntil=elapsed+duration;
      host.dataset.animation=clip.name;
      headChanged();
      return {name:clip.name,duration};
    },
    stopMotion(){
      work.end();
      trip=null;trips.rest(elapsed,feels(),600);
      clearScene();life.event('stop',elapsed);
      stopNovelClip();
      if(stageCue?.reveal){pointing?.reset();delete host.dataset.replyContact;delete host.dataset.grips;}
      memory.reset();flourishes.dismiss(elapsed);
      body.stop(elapsed);
      director.stop();
      response=waitingCue=undefined;
      flourish=null;
      requested=null;asked.clear();
      hopStart=-Infinity;
      motionLayer?.stop();
    },
    setShown(value){if(shown===value)return;shown=value;visibility();},
    setBackgroundWork(kind){
      // A moment ends what she was doing, except that she goes on after `again`.
      if(kind!=='again')background=kind&&Object.hasOwn(OWN_WORK,kind)?kind as OwnWork:null;
      if(kind&&Object.hasOwn(OWN_MOMENTS,kind)&&phase==='idle'&&!quiet&&!dragging&&!reducedMotion.matches)this.playMotion?.({name:OWN_MOMENTS[kind as OwnMoment]});
    },
    touch(point){
      life.event('touch',elapsed);minded=elapsed;
      if(!vrm)return;
      flourishes.reset();
      const at=point&&[point.x,point.y].every(Number.isFinite)?point:cursor;
      if(idleTracker.sleeping){idleTracker.activity(elapsed);return;}
      idleTracker.activity(elapsed);
      const kind=classifyTouch(at,lastHead,pokes,elapsed);
      pokes.push(elapsed);while(pokes.length>6)pokes.shift();
      feel(kind);host.dataset.reaction=kind;
      if(kind==='pat')patStart=elapsed;else if(!seated&&!lying)hopStart=elapsed;
      flourish=null;
    },
    speak(cue){
      if(cue && typeof cue==='object' && 'stop' in cue && cue.stop===true)speechAccent=0;
      speech.cue(cue,performance.now()/1000);
    },
    setLocomotion(value){
      if(staged)return;
      const previous=locomotion?.kind;
      locomotion=value&&['ready','float','dash','hover','stand','fall','thrown','trip'].includes(value.kind)&&[value.facing,value.progress,value.duration,value.size??1].every(Number.isFinite)&&(value.size??1)>0?{...value,at:elapsed}:null;
      const next=locomotion?.kind;
      if(next===previous)return;
      if(!next)settledAt=elapsed+.5;
      if((next==='fall'||next==='thrown')&&vrm)feel('fall');
      if(!next&&(previous==='fall'||previous==='thrown')&&vrm){squashStart=elapsed;feel('land');}
      if(next)idleTracker.activity(elapsed);
      host.dataset.locomotion=next??'none';
      if(elapsed>=gestureUntil)chooseAnimation();
    },
    setPanelMotion(value){
      if(![value.x,value.y].every(Number.isFinite))return;
      panel={x:value.x,y:value.y};if(value.dragging)work.end();
      inertia.observe(value,elapsed);
      if(dragging&&!value.dragging&&vrm)feel('land');
      if(value.dragging){trip=null;clearScene();idleTracker.activity(elapsed);}
      if(value.dragging){memory.reset();flourish=null;}
      dragging=value.dragging;
      // Lifted off its seat now, not when native is next asked where it sits.
      if(dragging&&!staged&&placementKind!==0)applyPlacement(desktopPlacement=0);
    },
    setCursor(position){cursor=position&&[position.x,position.y].every(Number.isFinite)?position:null;},
    setQuiet(value){
      if(value){trip=null;clearScene();stopNovelClip();if(stageCue?.reveal){pointing?.reset();delete host.dataset.replyContact;delete host.dataset.grips;}}
      memory.reset();quiet=value;
      flourish=null;
      flourishes.reset();
      body.stop(elapsed);
    },
    typing(){
      clearScene();
      stopNovelClip();
      if(stageCue?.reveal){pointing?.reset();delete host.dataset.replyContact;delete host.dataset.grips;}
      typingUntil=elapsed+1.8;
      response=undefined;
      director.stop();
      interruptActivity();
    },
    sceneActive(){return sceneAction!==null;},
    pullReady(){
      if(sceneAction!=='pull'||motionLayer?.occupied||document.hidden||!gripContact)return false;
      if(gripContact.sceneToken!==sceneToken||gripContact.frameId!==frameId)return false;
      if(performance.now()-gripContact.atMs>120)return false;
      return Boolean(gripContact.left?.inContact&&gripContact.right?.inContact);
    },
    sceneAction(action){
      clearScene();
      if(!action)return true;
      if(!vrm||phase!=='idle'||dragging||stageCue||quiet||staged||requested||motionLayer?.request||
        reducedMotion.matches||elapsed<typingUntil||pointingTarget||lying)return false;
      interruptActivity();
      idleTracker.activity(elapsed);
      director.stop();response=undefined;
      const bounds=host.getBoundingClientRect();
      const view=screenBounds??{x:0,y:0,width:innerWidth,height:innerHeight};
      const worldPerPixel=2*(camera.position.z-pivotCenter.z)*Math.tan(THREE.MathUtils.degToRad(camera.getEffectiveFOV()/2))/Math.max(1,bounds.height);
      const cx=bounds.x+bounds.width/2,cy=bounds.y+bounds.height/2;
      const left=Math.max(view.x,bounds.x),right=Math.min(view.x+view.width,bounds.right);
      edgeSide=cx-left<right-cx?-1:1;
      edgeOffset=action==='peek'?((edgeSide<0?left:right)-cx)*worldPerPixel:
        (cy-Math.max(view.y,bounds.y)-6)*worldPerPixel-modelHeight*developmentModelScale*autoScale*.54;
      sceneAction=action;sceneStart=elapsed;host.dataset.sceneAction=action;
      return true;
    },
    observeWindow(change){
      if(!overlayBudget.isOwner(ownerToken)||phase!=='idle'||quiet||sceneAction||stageCue||dragging||elapsed<typingUntil||reducedMotion.matches||
        motionLayer?.request||requested||idleTracker.sleeping||overlayBudget.constrained||response)return;
      life.event(change,elapsed);
      const name=life.notice(elapsed,personality);
      if(name)response={name,until:elapsed+(name==='investigate'?3.2:1.6)};
    },
    acknowledgeLayout(){
      if(phase!=='idle'||quiet||elapsed<typingUntil||dragging||requested||motionLayer?.request||stageCue||reducedMotion.matches||idleTracker.sleeping)return;
      interruptActivity();
      response={name:'nod',until:elapsed+1.4};
    },
    canReachPoint(screenPoint,side){
      if(!vrm||!pointing||reducedMotion.matches||quiet||dragging||staged||motionLayer?.occupied||elapsed<typingUntil)return false;
      const handSide=side?replyLeadSide(side):null;
      if(!handSide)return false;
      vrm.scene.updateMatrixWorld(true);
      const pin=projectScreenToArmPlane(screenPoint,handSide);
      return Boolean(pin&&pointing.canReach(handSide,pin));
    },
    setPerformance(cue){
      if(cue)clearScene();
      if(!cue && stageCue?.reveal){
        pointing?.reset();
        delete host.dataset.replyContact;
        delete host.dataset.grips;
      }
      if(cue && cue.beat!==stageCue?.beat){
        beatStart=elapsed;
        idleTracker.activity(elapsed);
        interruptActivity();
        response=undefined;
        director.stop();
      }
      stageCue=cue;
    },
    setUiFocus(position){const next=position&&[position.x,position.y].every(Number.isFinite)?position:null;if(next&&!uiFocus)uiFocusAt=elapsed;uiFocus=next;},
    setPointingTarget(position){if(position)clearScene();pointingTarget=position&&[position.x,position.y].every(Number.isFinite)?position:null;},
    scaleByWheel(deltaPixels){
      const next=scalePreference.wheel(deltaPixels,false),ratio=next/developmentModelScale;
      if(next===developmentModelScale)return;
      if(scaleSaveTimer!==undefined)clearTimeout(scaleSaveTimer);
      scaleSaveTimer=setTimeout(()=>{scaleSaveTimer=undefined;scalePreference.save();},180);
      developmentModelScale=next;headChanged();applyPivotScale();stableSupport=undefined;captureSupportAt=elapsed;for(const base of springBase.values())base.power*=ratio;
      if(vrm?.springBoneManager){
        for(const collider of vrm.springBoneManager.colliders){if('radius' in collider.shape&&typeof collider.shape.radius==='number')collider.shape.radius*=ratio;}
        for(const joint of vrm.springBoneManager.joints){joint.settings.hitRadius*=ratio;joint.settings.stiffness*=ratio;joint.settings.gravityPower*=ratio;}
        springResetPending=true;
      }
      host.dataset.modelScale=String(next);scaleProjection();
    },
    setSeated(next){seated=next;if(elapsed>=gestureUntil)chooseAnimation();},
    setViewport(rect){screenBounds=rect;},
    setErrand(value,at){
      if(at&&[at.x,at.y].every(Number.isFinite))panel={x:at.x,y:at.y};
      const placed=(r:{x:number;y:number;width:number;height:number})=>({x:r.x+panel.x,y:r.y+panel.y,width:r.width,height:r.height});
      errand=value&&[value.x,value.y,value.width,value.height].every(Number.isFinite)?{...placed(value),window:value.window?placed(value.window):null}:null;
      if(errand)errandSeenAt=elapsed;
      // Its window closed, or someone picked her up.
      else if(work.step&&elapsed-errandSeenAt>.6)work.end();
    },
    drive(step){
      if(!vrm||!drives()){work.end();return {shown:false};}
      if(step.stage==='end'){work.show(step,elapsed);return {shown:Boolean(work.step)};}
      clearScene();idleTracker.activity(elapsed);errandSeenAt=elapsed;waitingCue=undefined;
      if(requested?.own)requested=null;
      if(ownRequest&&motionLayer?.request)motionLayer.stop();
      work.show(step,elapsed);
      return {shown:Boolean(work.step)};
    },
    setSupportSurface(value){
      const next=supports.observe(value,elapsed);
      supportSurface=next?value:null;
      if(!supportSurface)ledgeFraction=undefined;
    },
    setPlacement(kind){if(dragging)kind=0;desktopPlacement=kind;if(!staged)applyPlacement(kind);},
    async loadAnimation(file,kind){if(file.size<=0||file.size>16*1024*1024||!(/\.(fbx|json|vrma)$/i.test(file.name)))throw new Error('Choose an FBX, VRMA or evaluated humanoid JSON animation up to 16 MiB.');const selection=(animationSelection.get(kind)??0)+1;animationSelection.set(kind,selection);const bytes=await file.arrayBuffer();if(disposed||animationSelection.get(kind)!==selection)return;installAnimation(kind,bytes);animationBytes.set(kind,bytes);},
    geometry(){
      if(staged)return stagedGeometry;
      if(!vrm)return undefined;vrm.scene.updateMatrixWorld(true);
      const rect=host.getBoundingClientRect();const project=(p:THREE.Vector3)=>{p.project(camera);return{x:rect.x+(p.x+1)*rect.width/2,y:rect.y+(1-p.y)*rect.height/2};};
      const hip=vrm.humanoid.getRawBoneNode('hips');if(!hip)return undefined;const hipWorld=hip.getWorldPosition(new THREE.Vector3());
      // Contact slightly below the pelvis lifts seated bodies above the supporting edge.
      if(seated){
        hipWorld.y-=modelHeight*developmentModelScale*autoScale*.035;
        if(modelPivot && (!stableSupport||Number.isFinite(captureSupportAt)))
          seatOffset=(hipWorld.y-modelPivot.position.y)/Math.max(.001,modelPivot.scale.y);
      }
      if(lying&&floorContacts&&modelPivot&&(!stableSupport||Number.isFinite(captureSupportAt)))
        seatOffset=(floorContacts[0].y-modelPivot.position.y)/Math.max(.001,modelPivot.scale.y);
      // Where she touches things is told as if she were at her own size and depth: native movement adds the rest.
      const flat=<T,>(measure:()=>T)=>{if(!depth.x)return measure();aimDepth(false);try{return measure();}finally{aimDepth();}};
      const seat=flat(()=>project(hipWorld));
      const bounds=new THREE.Box3();for(const name of Object.keys(vrm.humanoid.humanBones) as import('@pixiv/three-vrm').VRMHumanBoneName[]){const node=vrm.humanoid.getRawBoneNode(name);if(node)bounds.expandByPoint(node.getWorldPosition(new THREE.Vector3()));}const soleY=bounds.min.y-modelHeight*developmentModelScale*autoScale*.02,standWorld=new THREE.Vector3(hipWorld.x,soleY,hipWorld.z);bounds.expandByScalar(modelHeight*developmentModelScale*autoScale*.09);const corners=[];for(const x of [bounds.min.x,bounds.max.x])for(const y of [bounds.min.y,bounds.max.y])for(const z of [bounds.min.z,bounds.max.z])corners.push(project(new THREE.Vector3(x,y,z)));
      const x=Math.max(0,Math.min(...corners.map(p=>p.x))),y=Math.max(0,Math.min(...corners.map(p=>p.y)));const right=Math.min(innerWidth,Math.max(...corners.map(p=>p.x))),bottom=Math.min(innerHeight,Math.max(...corners.map(p=>p.y)));
      // What lies on the floor touches the edge; the nearest part shows lowest and stays in view.
      const contact={x:seat.x,y:lying&&floorContacts?Math.min(innerHeight,Math.max(0,flat(()=>Math.max(...floorContacts!.map(point=>project(point.clone()).y))))):seat.y};
      if(seated||lying){if(!stableSupport)stableSupport=contact;if(elapsed>=captureSupportAt){stableSupport=contact;captureSupportAt=Infinity;}}
      const support=(seated||lying)?stableSupport??contact:contact;
      pointerHit={x,y,width:Math.max(1,right-x),height:Math.max(1,bottom-y)};
      const headNode=vrm.humanoid.getRawBoneNode('head');
      let head:{x:number;y:number;width:number;height:number}|undefined;
      if(headNode){
        const world=headNode.getWorldPosition(new THREE.Vector3());
        const centre=project(world.clone());
        const edge=project(world.clone().add(new THREE.Vector3(modelHeight*developmentModelScale*autoScale*.055,0,0)));
        const radius=Math.max(8,Math.abs(edge.x-centre.x));
        head={x:centre.x-radius,y:centre.y-radius,width:radius*2,height:radius*2};
      }
      lastHead=head;
      // Native placement must not attach to a contact measured midway through a pose blend.
      const supportReady=!(seated||lying)||captureSupportAt===Infinity;
      // Where native movement stands it; held steady while a move runs.
      if(!stand||((!locomotion||(locomotion.kind==='ready'&&!seated))&&!motionLayer?.airborne))stand=flat(()=>project(standWorld));
      // A motion that holds it in place, or one it was asked to play, keeps it put.
      const autonomy=motionLayer?.holding||motionLayer?.source==='request'?0:autonomyEnergy(phase,{reducedMotion:reducedMotion.matches,sleeping:idleTracker.sleeping,dragging,speaking:speech.speaking(performance.now()/1000)});
      // A standing motion asked for on a seat: get up for it, clear of the edge if it leaves the ground.
      const rise=requested?.motion.stance==='stand'&&!quiet&&!reducedMotion.matches&&!dragging&&elapsed>=typingUntil&&!stageCue?requested:null;
      const standFor=rise?{standFor:rise.seconds+.35,lift:airborne(rise.motion)?1:0}:locomotion?.kind==='hover'||locomotion?.kind==='stand'?{standFor:motionLayer?.remaining(elapsed)??0}:{};
      const goal=pointingTarget?{goalX:pointingTarget.x,goalY:pointingTarget.y}:{};
      return{placement:placementKind,supportReady,headReady:elapsed>=headSettlesAt,seatX:support.x,seatY:support.y,feetY:bottom,standX:Math.max(0,stand.x),standY:Math.max(0,stand.y),autonomy:sceneAction||quiet||elapsed<typingUntil||stageCue||memory.waiting?0:Math.min(1,autonomy*2*personality.movementEnergy),...goal,...standFor,errand:Boolean(work.step&&drives()),aloft:Boolean(motionLayer?.airborne||(locomotion&&locomotion.kind!=='ready')),through:depth.x>.47,centreX:rect.x+rect.width/2,centreY:rect.y+rect.height/2,...(trip?{trip:{id:trip.id,kind:trip.kind,stay:trip.stay,reach:trip.reach}}:{}),hit:pointerHit,head};
    },
    setAppearance(value){
      appearance=value;showAppearance();
      try{window.localStorage.setItem('assistant.avatar.appearance.v1',value);}catch{/* The choice still holds for this session. */}
    },
    appearance:()=>drawn||anime?appearance:undefined,
    async loadModel(file) {
      validateModelSize(file.size);
      if (!file.name.toLowerCase().endsWith('.vrm')) throw new Error('Choose a .vrm model.');
      const token = fence.begin();
      const [bytes,defaultAnimations] = await Promise.all([file.arrayBuffer(),readDefaultAnimations()]);
      if (!fence.accepts(token)) return false;
      const manager = new THREE.LoadingManager();
      // Local embedded resources only; a model cannot fetch arbitrary URLs.
      manager.setURLModifier((url) => {
        if (url.startsWith('data:') || url.startsWith('blob:')) return url;
        throw new Error('This VRM references external resources. Choose a self-contained model.');
      });
      const loader = new GLTFLoader(manager);
      loader.register((parser) => new VRMLoaderPlugin(parser));
      const gltf = await loader.parseAsync(bytes, '');
      const next = gltf.userData.vrm as VRM | undefined;
      if (!next) { VRMUtils.deepDispose(gltf.scene); throw new Error('This file contains no supported VRM avatar.'); }
      adoptSurprise(next.expressionManager);
      // Damaged drawings never block a usable model.
      const nextLook = await createDrawnLook(gltf,next).catch(()=>null);
      if (!fence.accepts(token)) { nextLook?.dispose(); VRMUtils.deepDispose(next.scene); return false; }
      VRMUtils.rotateVRM0(next);
      const bounds = new THREE.Box3().setFromObject(next.scene);
      const size = bounds.getSize(new THREE.Vector3());
      const center = bounds.getCenter(new THREE.Vector3());
      const flesh = measureFlesh(next, size.y);
      if (![size.x, size.y, size.z, center.x, center.y, center.z].every(Number.isFinite) || size.y <= 0) {
        nextLook?.dispose();VRMUtils.deepDispose(next.scene);
        throw new Error('This model has invalid geometry bounds.');
      }
      pointing?.reset();pointingTarget=null;
      drawn?.dispose();drawn=null;anime?.dispose();anime=null;faces=undefined;
      if (vrm) { motionLayer?.dispose();motionLayer=undefined; if(modelPivot)scene.remove(modelPivot);else scene.remove(vrm.scene); VRMUtils.deepDispose(vrm.scene); }
      attachedGesture?.dispose();mixer?.stopAllAction();if(vrm)mixer?.uncacheRoot(vrm.scene);
      // An odd model keeps its own materials or its standard expressions rather than failing to load.
      if(!nextLook)try{anime=createAnimeLook(next,size.y);}catch{anime=null;}
      try{faces=createFaceRig(next);}catch{faces=undefined;}
      host.dataset.faceRig=faces?.kind??'none';
      hairOcclusion=createHairSurfaceOcclusion(next,(nextLook??anime)?.materials);drawn=nextLook;showAppearance();
      vrm = next;stableSupport=undefined;captureSupportAt=elapsed;poseAlternate=false;poseSwitchAt=Infinity;actions.clear();fades.clear();active=undefined;mixer=new THREE.AnimationMixer(next.scene);
      pointing=createPointingRig(name=>next.humanoid.getNormalizedBoneNode(name as import('@pixiv/three-vrm').VRMHumanBoneName));
      const waveRig=createAttachedWaveRig(name=>next.humanoid.getNormalizedBoneNode(name as import('@pixiv/three-vrm').VRMHumanBoneName));
      attachedGesture=createAttachedGesture(mixer,waveRig.bindings,.35,waveRig.adapt);
      for(const [kind,bytes] of defaultAnimations)installAnimation(kind,bytes);
      for(const [kind,bytes] of animationBytes)installAnimation(kind,bytes);
      chooseAnimation();
      modelHeight=size.y;gazeBones.length=0;gazeYaw=0;gazePitch=0;hoverAttention.reset();pointerHit=undefined;

      bones.clear();
      for (const name of Object.keys(next.humanoid.humanBones) as import('@pixiv/three-vrm').VRMHumanBoneName[]) {
        const node = next.humanoid.getNormalizedBoneNode(name);
        if (node) {
          const down = next.meta.metaVersion === '0' ? 1.15 : -1.15;
          if (name === 'leftUpperArm') node.rotateZ(down);
          if (name === 'rightUpperArm') node.rotateZ(-down);
          bones.set(name, { node, rest: node.quaternion.clone() });
        }
      }
      const distance = Math.max(size.y, size.x / camera.aspect) / (2 * Math.tan(THREE.MathUtils.degToRad(15))) * 1.3;
      fitDistance=center.z+distance;camera.position.set(center.x, center.y, fitDistance);
      camera.far = Math.max(100, distance * 4);
      camera.lookAt(center);
      // A move in depth may have been under way with the old model.
      closeCamera.reset();
      camera.updateProjectionMatrix();
      modelPivot=new THREE.Group();modelPivot.rotation.order='YXZ';modelPivot.position.copy(center);next.scene.position.sub(center);rootRest.copy(next.scene.position);modelPivot.add(next.scene);scene.add(modelPivot);pivotCenter.copy(center);feetOffset=bounds.min.y-center.y;autoScale=1;bodyYaw=0;applyPivotScale();modelPivot.rotation.set(0,0,0);
      motionLayer?.dispose();requested=null;asked.clear();flourish=null;flourishes.reset();travel=undefined;
      plant=createStance(modelPivot,next.scene,
        name=>next.humanoid.getNormalizedBoneNode(name as import('@pixiv/three-vrm').VRMHumanBoneName),
        node=>gazeBones.push({node,base:node.quaternion.clone()}));
      floorRest=createFloorRest(name=>next.humanoid.getNormalizedBoneNode(name as import('@pixiv/three-vrm').VRMHumanBoneName),node=>gazeBones.push({node,base:node.quaternion.clone()}),flesh);floorContacts=undefined;
      motionLayer=createMotionLayer({viewer:()=>(staged?stageCamera:camera).position,surface:touchPoint,vrm:next,pivot:modelPivot,scene,modelHeight:size.y,floorLocal:feetOffset,remember:node=>gazeBones.push({node,base:node.quaternion.clone()})});
      resetBody();
      mood.reset();inertia.reset();idleTracker.reset(elapsed);sleepWeight=0;dragWeight=0;hopStart=patStart=-Infinity;lastHead=undefined;pokes.length=0;springBase.clear();mouth.reset();speech.reset();speechAccent=0;locomotion=null;stand=undefined;squashStart=-Infinity;
      // Spring settings are world-space lengths/forces in three-vrm 3.5.5.
      // Keep loaded colliders and their offsets; match their radii to display scale.
      let hairJoints=0;
      if(next.springBoneManager){
        for(const collider of next.springBoneManager.colliders){if('radius' in collider.shape&&typeof collider.shape.radius==='number')collider.shape.radius*=developmentModelScale;}
        for(const joint of next.springBoneManager.joints){
          joint.settings.hitRadius*=developmentModelScale;
          joint.settings.stiffness*=developmentModelScale;
          joint.settings.gravityPower*=developmentModelScale;
          if(/hair/i.test(joint.bone.name)&&joint.settings.gravityPower===0){joint.settings.gravityPower=.12*developmentModelScale;joint.settings.gravityDir.set(0,-1,0);hairJoints++;}
        }
        next.scene.updateWorldMatrix(true,true);next.springBoneManager.reset();
        for(const joint of next.springBoneManager.joints)springBase.set(joint,{dir:joint.settings.gravityDir.clone(),power:joint.settings.gravityPower});
      }
      host.dataset.springJoints=String(next.springBoneManager?.joints.size??0);host.dataset.hairGravityJoints=String(hairJoints);
      host.dataset.modelScale=String(developmentModelScale);scaleProjection();headChanged();
      return true;
    },
    dispose() {
      if(scaleSaveTimer!==undefined){clearTimeout(scaleSaveTimer);scalePreference.save();}
      if (disposed) return;
      disposed = true;geometryListeners.clear();
      overlayBudget.deactivate(ownerToken);
      fence.dispose();
      renderer.setAnimationLoop(null);
      document.removeEventListener('visibilitychange', visibility);
      resizeObserver.disconnect();
      marks.dispose();pointing?.reset();pointingTarget=null;motionLayer?.dispose();
      drawn?.dispose();drawn=null;anime?.dispose();anime=null;faces=undefined;
      if (vrm) VRMUtils.deepDispose(vrm.scene);
      bones.clear();
      stopNovelClip();
      attachedGesture?.dispose();mixer?.stopAllAction();if(vrm)mixer?.uncacheRoot(vrm.scene);animationBytes.clear();actions.clear();
      renderer.dispose();
      renderer.domElement.remove();
    }
  };
  return api;
}
