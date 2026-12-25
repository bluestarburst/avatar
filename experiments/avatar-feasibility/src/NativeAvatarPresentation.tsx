import {createPerformance} from './performance.js';
import {personality} from './personality.js';
import type {RenderAvatarApproval} from './avatarApproval.js';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { AssistantPresentation } from '@assistant/core/presentation';
import { AvatarPresentation } from './AvatarPresentation.js';
import type { AvatarSurface, AvatarNavigation } from './surface.js';
import type { NativeOverlay, NativeOverlayLease, NativeGuidanceState, NativeDesktopControl, NativeGuidanceGoal } from './nativeOverlay.js';
import type { mountAvatarRenderer } from './renderer.js';
import { TRAY_SLOTS, type TraySlot } from './retarget.js';
import type { RenderAvatarReports, RenderAvatarMarkdown } from './avatarChat.js';
import './nativeSurface.css';
import {mountAvatarSettings} from './avatarSettings.js';
import {recordAvatarClickTrace} from './avatarClickTrace.js';
import {avatarUiScale,unscaleRect} from './avatarUiScale.js';
import {OWN_MOMENTS,OWN_WORK,type OwnMoment,type OwnWork} from './motionScript.mjs';
import {headPanelLayout} from './settingsState.mjs';

export interface GuidanceControlProps {onStop():void;pending:boolean;feedback:string;instruction:string;canStop:boolean;canTakeover:boolean;onTakeover():void;onHandback():void;desktopSupported:boolean;humanControl:boolean;ownsControl:boolean;controlPending:boolean;onPause():void;onResume():void;canPause:boolean;canResume:boolean;goalPending:boolean}

type SubscribeToMenu=(listener:(action:string)=>void)=>Promise<()=>void>;
/** Lip-sync cues from speech playback in another window or the native player. */
type SubscribeToSpeech=(listener:(cue:unknown)=>void)=>Promise<()=>void>;
/** A request from `avatar motion …` or `avatar background …`; the handler's return value is the answer. */
export type AvatarMotionRequest={stage?:string;action?:string;direction?:string|null;found?:boolean;precise?:boolean;kind:'play'|'stop'|'background'|'drive';name?:string;motion?:unknown;seconds?:number|null;work?:string|null};
type SubscribeToMotion=(handler:(request:AvatarMotionRequest)=>unknown)=>Promise<()=>void>;
/** One existing shell/presentation; native tray owns every setting. */
export function NativeAvatarPresentation({presentation,overlay,createRenderer,connected=true,subscribeToMenu,subscribeToSpeech,subscribeToMotion,readCursor,navigation,externalApproval=false,renderApproval,renderGuidanceControls,renderReports,renderMarkdown}: {presentation:AssistantPresentation;overlay:NativeOverlay;createRenderer?:typeof mountAvatarRenderer;connected?:boolean;subscribeToMenu?:SubscribeToMenu;subscribeToSpeech?:SubscribeToSpeech;subscribeToMotion?:SubscribeToMotion;readCursor?:()=>Promise<{x:number;y:number}>;navigation?:AvatarNavigation;externalApproval?:boolean;renderApproval?:RenderAvatarApproval;renderGuidanceControls?:(props:GuidanceControlProps)=>ReactNode;renderReports?:RenderAvatarReports;renderMarkdown?:RenderAvatarMarkdown}) {
  const container=useRef<HTMLDivElement>(null);
  const surface=useRef<AvatarSurface|null>(null);
  const connectedNow=useRef(connected);connectedNow.current=connected;
  const layoutRevision=useRef(0);
  const stage=useRef<ReturnType<typeof createPerformance>|null>(null);
  const controls=useRef<HTMLDivElement>(null);
  const lease=useRef<NativeOverlayLease|undefined>(undefined);
  const currentGuidance=useRef<NativeGuidanceState|null>(null);
  const stopRequest=useRef<string|null>(null);
  const [guidance,setGuidance]=useState<NativeGuidanceState|null>(null);
  const [stopState,setStopState]=useState<{key:string;pending:boolean;feedback:string}|null>(null);
  const desktop=useRef<NativeDesktopControl|null>(null);
  const desktopCall=useRef(0),desktopPending=useRef(false);
  const [desktopState,setDesktopState]=useState<NativeDesktopControl|null>(null);
  const [controlState,setControlState]=useState({pending:false,feedback:''});
  const currentGoal=useRef<NativeGuidanceGoal|null>(null),goalCall=useRef(0),goalPending=useRef(false);
  const [goalState,setGoalState]=useState<NativeGuidanceGoal|null>(null);
  const [goalControl,setGoalControl]=useState({pending:false,feedback:''});
  const inspectGoal=useRef<()=>void>(()=>{});
  // A saved goal may outlive its worker. Only a successful native selection
  // associates a currently presented run with that goal; visual proximity does
  // not authorize taking control of another task.
  const selectedRun=useRef<string|null>(null);
  const [selectedRunState,setSelectedRunState]=useState<string|null>(null);
  /** No VRM is chosen yet (none is bundled): the overlay asks for one. */
  const [needsModel,setNeedsModel]=useState(false);
  const [modelPrompt,setModelPrompt]=useState('');
  const belongsToGoal=(state:NativeGuidanceState|null)=>!currentGoal.current||guidanceKey(state)===selectedRun.current;
  const acceptGoal=(result:NativeGuidanceGoal,owner:NativeOverlayLease,call:number)=>{
    if(lease.current!==owner||call!==goalCall.current)return false;
    if(result.status&&result.status!=='ok')return true;
    const next=result.goalID&&['active','paused'].includes(result.state??'')?result:null;
    if(JSON.stringify(next)!==JSON.stringify(currentGoal.current)){
      if(next?.goalID&&next.goalID!==currentGoal.current?.goalID)setGoalControl({pending:false,feedback:''});
      currentGoal.current=next;setGoalState(next);
      if(!next){selectedRun.current=null;setSelectedRunState(null);}
    }
    return true;
  };
  const onGoalControl=(operation:'pause'|'resume'|'stop')=>{
    const owner=lease.current,id=currentGoal.current?.goalID;
    if(!owner||!id||goalPending.current)return;
    const call=++goalCall.current;goalPending.current=true;
    setGoalControl({pending:true,feedback:operation==='pause'?'Requesting pause…':operation==='resume'?'Requesting resume…':'Requesting stop…'});
    surface.current?.setPointingTarget(null);
    void owner.guidanceGoal(operation,{goalID:id}).then(result=>{
      if(!acceptGoal(result,owner,call))return;
      setGoalControl({pending:false,feedback:result.status&&result.status!=='ok'?result.reason??'Hermes could not apply this control.':result.state==='paused'?'Work is paused.':operation==='resume'&&result.state==='active'?'Resumed. Hermes will observe before continuing.':result.state==='stopped'?'Work is stopped.':result.state==='completed'?'Work has completed.':result.state==='blocked'?'Work is blocked. Check Assistant for the reason.':''});
    }).catch(()=>{
      if(lease.current===owner&&call===goalCall.current)setGoalControl({pending:false,feedback:'Could not confirm the change. Inspecting goal state; no action was repeated.'});
    }).finally(()=>{if(lease.current===owner&&call===goalCall.current){goalPending.current=false;inspectGoal.current();}});
  };
  const acceptDesktop=(result:NativeDesktopControl,owner:NativeOverlayLease,call:number)=>{
    if(lease.current!==owner||call!==desktopCall.current||desktop.current?.epoch!==undefined&&result.epoch!==undefined&&result.epoch<desktop.current.epoch)return false;
    desktop.current=result;setDesktopState(result);
    if(!result.supported||result.holder==='human')surface.current?.setPointingTarget(null);
    return true;
  };
  const onDesktopControl=(operation:'takeover'|'handback')=>{
    const owner=lease.current,actual=currentGuidance.current;
    if(!owner||desktopPending.current||operation==='takeover'&&(!actual?.runID||goalPending.current||currentGoal.current?.state==='paused'||!belongsToGoal(actual))||operation==='handback'&&!(desktop.current?.holder==='human'&&desktop.current.owned))return;
    const call=++desktopCall.current;desktopPending.current=true;setControlState({pending:true,feedback:operation==='takeover'?'Requesting desktop control…':'Returning desktop control…'});
    surface.current?.setPointingTarget(null);
    void owner.desktopControl(operation,operation==='takeover'?{runID:actual!.runID!,ownerEpoch:actual!.ownerEpoch}:undefined).then(result=>{
      if(!acceptDesktop(result,owner,call))return;
      setControlState({pending:false,feedback:result.holder==='human'?(result.owned?'You have desktop control.':'Another controller has desktop control.'):'Desktop control returned. Hermes must observe the screen again.'});
    }).catch(()=>{
      if(lease.current===owner&&call===desktopCall.current)setControlState({pending:false,feedback:'Could not confirm desktop control. Refreshing its status; no action was repeated.'});
      // Inspect an unknown outcome; never retry a control mutation implicitly.
      void owner.desktopControl('read').then(result=>acceptDesktop(result,owner,call)).catch(()=>undefined);
    }).finally(()=>{if(lease.current===owner&&call===desktopCall.current)desktopPending.current=false;});
  };
  const guidanceKey=(state:NativeGuidanceState|null)=>state?.runID?JSON.stringify([state.ownerEpoch,state.runID]):null;
  const onStop=()=>{
    if(currentGoal.current?.goalID){onGoalControl('stop');return;}
    const actual=currentGuidance.current,key=guidanceKey(actual),owner=lease.current;
    if(!actual?.runID||!key||!owner||stopRequest.current===key)return;
    surface.current?.setPointingTarget(null);
    stopRequest.current=key;setStopState({key,pending:true,feedback:'Requesting stop…'});
    void owner.stopGuidance(actual.runID,actual.ownerEpoch).then(()=>{
      if(guidanceKey(currentGuidance.current)===key)setStopState({key,pending:true,feedback:'Stop requested; waiting for Hermes.'});
    }).catch(()=>{
      if(guidanceKey(currentGuidance.current)===key){stopRequest.current=null;setStopState({key,pending:false,feedback:'Could not confirm the stop. Check Assistant before continuing.'});}
    });
  };
  useEffect(()=>{
    let alive=true;let current:NativeOverlayLease|undefined;let frame=0,placementRequest=0,lastPlacementReply=0;
    const root=container.current!;
    setGuidance(null);setGoalState(null);setSelectedRunState(null);setGoalControl({pending:false,feedback:''});setDesktopState(null);setControlState({pending:false,feedback:''});
    let resizing=false;
    const regionWarning='Overlay positioning unavailable. Use the tray settings.';
    let regionSendHint:{node:HTMLButtonElement;title:string}|undefined;
    const surfaceSerial=()=>Number(root.querySelector<HTMLElement>('[data-avatar-surface-serial]')?.dataset.avatarSurfaceSerial??0);
    const trace=(event:string,fields:Record<string,string|number|boolean|null>)=>recordAvatarClickTrace(root.ownerDocument.defaultView,event,fields);
    const layoutAllowed=()=>Boolean(connectedNow.current && current?.supported && !desktopPending.current &&
      !goalPending.current && !currentGoal.current && !currentGuidance.current &&
      !desktop.current?.holder && presentation.getSnapshot().activity.phase==='idle');
    const performanceStage=createPerformance(root,{
      snapshot:()=>presentation.getSnapshot(),
      actor:()=>surface.current?.geometry()?.hit,
      blocked:()=>Boolean(systemQuiet || !alive || !connectedNow.current || !current?.supported || currentGuidance.current || currentGoal.current ||
        desktopPending.current || goalPending.current || desktop.current?.holder==='human' ||
        root.dataset.dragging || root.querySelector('[data-approval-review]:not([hidden]),[data-approval-panel]:not([hidden]),.avatar-model-prompt')),
      cue:cue=>surface.current?.setPerformance(cue),
      canReach:(point,side)=>surface.current?.canReachPoint(point,side)??true,
      energy:()=>quiet?0:personality.expressiveness,
      changed:()=>publish(true),
    });
    stage.current=performanceStage;
    const checkPerformance=()=>{
      if(!layoutAllowed())layoutRevision.current++;
      performanceStage.valid();
    };
    root.addEventListener('avatar-snapshot',checkPerformance);
    let pointer: {x:number;y:number}|null=null;
    let quiet=false,systemQuiet=false;
    function cancelScene(){
      layoutRevision.current++;
      surface.current?.sceneAction(null);
    }
    const escape=(event:KeyboardEvent)=>{if(event.key==='Escape')cancelScene();};
    window.addEventListener('keydown',escape);
    const settings=mountAvatarSettings(root,{
      geometry:()=>surface.current?.geometry(),
      read:async()=>{
        if(!current)throw new Error('Overlay unavailable.');
        const items=await current.settingsMenu();
        const poses=layoutAllowed()&&!quiet&&!systemQuiet&&!performanceStage.active()?
          [{id:'scene',label:'Movement',enabled:true,items:[
            {id:'trip-come-close',label:'Come closer',enabled:true},
            {id:'trip-go-far',label:'Go far off',enabled:true},
            {id:'trip-hide',label:'Hide behind a window',enabled:true},
            {id:'trip-tour',label:'Fly round',enabled:true},
            {id:'scene-peek',label:'Peek in',enabled:true},
            {id:'scene-hang',label:'Hang and swing',enabled:true},
            {id:'scene-pull',label:'Pull',enabled:true},
            {id:'scene-stop',label:'Return to rest',enabled:true},
          ]}]:[];
        const look=surface.current?.appearance();
        return [...performanceStage.menu(),...poses,...(look?[{id:'look-drawn',label:'Anime look',checked:look==='drawn',enabled:true}]:[]),...(pointer && !performanceStage.active() && layoutAllowed()
          ? [{id:'stage-pointer',label:'Highlight pointer for 10 seconds',enabled:true}] : []),{id:'stage-quiet',label:'Quiet movement',checked:quiet,enabled:true},...items.filter(item=>!item.id.startsWith('layout-confirm-') || layoutAllowed())];
      },
      action:async id=>{
        // A new look never interrupts what it is doing.
        if(id==='look-drawn'){surface.current?.setAppearance(surface.current.appearance()==='drawn'?'model':'drawn');return;}
        cancelScene();
        if(id==='scene-stop'){surface.current?.stopMotion();return;}
        if(id.startsWith('trip-')){
          if(!layoutAllowed()||quiet||systemQuiet)throw new Error('Motion unavailable while busy or in quiet mode.');
          surface.current?.playMotion({name:id.slice(5)});return;
        }
        if(id==='scene-peek'||id==='scene-hang'||id==='scene-pull'){
          if(!layoutAllowed()||quiet||systemQuiet||!surface.current?.sceneAction(id.slice(6) as import('./life.js').SceneAction))
            throw new Error('Motion unavailable while busy or reduced motion is enabled.');
          return;
        }
        if((id==='notice-start'||id==='avatar-next-display')&&!layoutAllowed())throw new Error('Desktop is busy.');
        if(id==='stage-quiet'){
          quiet=!quiet;
          if(quiet)performanceStage.stop();
          surface.current?.setQuiet(quiet||systemQuiet);
          return;
        }
        if(id==='stage-pointer'){
          if(!pointer||!layoutAllowed()||!performanceStage.highlight(pointer))accessibleError('Pointer unavailable.');
          return;
        }
        if(id==='stage-end')return performanceStage.stop();
        if(id==='stage-card'||id==='stage-wide'){
          if(!performanceStage.start(id==='stage-wide'))accessibleError('Reply changed or insufficient space. Open chat to read it.');
          return;
        }
        if(!current)throw new Error('Overlay unavailable.');
        if(id.startsWith('layout-confirm-')){
          performanceStage.stop();
          if(!layoutAllowed())throw new Error('Desktop is busy.');
        }
        const revision=++layoutRevision.current;
        const owner=current, actor=surface.current, conversation=presentation.getSnapshot().workspace.activeConversationId;
        const relevant=()=>revision===layoutRevision.current && alive && owner===current &&
          actor===surface.current && !performanceStage.active() && layoutAllowed() &&
          presentation.getSnapshot().workspace.activeConversationId===conversation && !document.hidden;
        let verified=await owner.settingsAction(id);
        if(!id.startsWith('layout-confirm-')||!relevant())return;
        if(verified==='armed'){
          const gesture=!quiet&&!systemQuiet&&actor?.sceneAction('pull');
          // Wait for the renderer to reach contact. A throttled or hidden
          // renderer must never execute a delayed move after the gesture.
          if(gesture){
            const until=performance.now()+1400;
            while(relevant() && actor?.sceneActive() && !actor.pullReady()){
              if(performance.now()>=until){cancelScene();throw new Error('Movement timed out.');}
              await new Promise(resolve=>window.setTimeout(resolve,32));
            }
          }
          if(!relevant()||(gesture&&(!actor?.sceneActive()||!actor.pullReady())))return;
          try { verified=await owner.settingsAction('finish-layout-'+id); }
          catch(error){actor?.sceneAction(null);throw error;}
        }
        if(verified===true && relevant() && !quiet && !systemQuiet)actor?.acknowledgeLayout();
      },
      error:accessibleError,
    });
    let drag:{id:number;x:number;y:number;node:HTMLElement}|undefined;
    let queuedX=0,queuedY=0,dragFrame=0,moving=false;
    const scheduleMove=()=>{if(dragFrame||moving||!alive)return;dragFrame=requestAnimationFrame(()=>{
      dragFrame=0;if(!current?.supported||moving||(!queuedX&&!queuedY))return;
      const x=queuedX,y=queuedY;queuedX=0;queuedY=0;moving=true;
      void current.moveBy(x,y).catch(()=>accessibleError('Avatar movement failed.')).finally(()=>{moving=false;if(alive&&(queuedX||queuedY))scheduleMove();});
    });};
    const accumulate=(event:PointerEvent)=>{if(!drag||event.pointerId!==drag.id)return;queuedX+=event.screenX-drag.x;queuedY+=event.screenY-drag.y;drag.x=event.screenX;drag.y=event.screenY;scheduleMove();};
    const pointerDown=(event:PointerEvent)=>{
      if(event.button!==0||!current?.supported||current.nativeDrag||!(event.target instanceof HTMLElement)||!event.target.closest('[data-stage]'))return;
      const geometry=surface.current?.geometry();if(!geometry)return;const box=geometry.hit;
      trace('drag.pointerdown',{surface:surfaceSerial(),x:event.clientX,y:event.clientY,hitX:box.x,hitY:box.y,hitWidth:box.width,hitHeight:box.height});
      if(event.clientX<box.x||event.clientX>box.x+box.width||event.clientY<box.y||event.clientY>box.y+box.height)return;
      performanceStage.stop();event.preventDefault();const node=event.target;node.setPointerCapture(event.pointerId);drag={id:event.pointerId,x:event.screenX,y:event.screenY,node};root.dataset.dragging='true';
    };
    const pointerMove=(event:PointerEvent)=>{if(drag){event.preventDefault();accumulate(event);}};
    const pointerEnd=(event:PointerEvent)=>{if(!drag||event.pointerId!==drag.id)return;accumulate(event);if(drag.node.hasPointerCapture(event.pointerId))drag.node.releasePointerCapture(event.pointerId);drag=undefined;delete root.dataset.dragging;};
    root.addEventListener('pointerdown',pointerDown);root.addEventListener('pointermove',pointerMove);root.addEventListener('pointerup',pointerEnd);root.addEventListener('pointercancel',pointerEnd);
    function accessibleError(message:string){const send=root.querySelector<HTMLButtonElement>('[data-send]');if(send)send.title=message;root.dataset.overlayError=message;}
    function updateGuidance(value:NativeGuidanceState|null,viewport?:{x:number;y:number;width:number;height:number}){
      const next=value?.schemaVersion===1&&value.runID?value:null;
      const changed=guidanceKey(currentGuidance.current)!==guidanceKey(next);
      if(guidanceKey(currentGuidance.current)!==guidanceKey(next)){
        currentGuidance.current=next;stopRequest.current=null;setGuidance(next);setStopState(null);
      }else{
        const previous=currentGuidance.current;
        currentGuidance.current=next;
        if(previous?.commandID!==next?.commandID||previous?.instruction!==next?.instruction||previous?.status!==next?.status)setGuidance(next);
      }
      if(next)performanceStage.stop();
      if(viewport)performanceStage.viewport(viewport);
      if(changed)readGoal();
      if((!next&&desktop.current?.holder!=='human'&&!currentGoal.current?.goalID)||!controls.current)return;
      const scale=avatarUiScale(root),bounds=unscaleRect(viewport??{x:0,y:0,width:innerWidth,height:innerHeight},scale);
      const model=surface.current?.geometry(),head=model?.head?unscaleRect(model.head,scale):undefined;
      const hit=model?.head??model?.hit,anchor=hit?unscaleRect(hit,scale):{x:bounds.x+bounds.width/2,y:bounds.y+100,width:0,height:0};
      const box=headPanelLayout({x:anchor.x+anchor.width+48/scale,y:anchor.y+44},bounds,{width:220,height:Math.max(52,controls.current.scrollHeight)},head,48/scale);
      if(box)Object.assign(controls.current.style,{left:box.x+'px',top:box.y+'px',width:box.width+'px',maxHeight:box.height+'px'});
    }
    function publish(uiOnly:unknown=false){cancelAnimationFrame(frame);frame=requestAnimationFrame(()=>{
      if(!alive||!current?.supported||resizing)return;
      const rectangles=Array.from(root.ownerDocument.querySelectorAll<HTMLElement>('[data-overlay-region]'))
        .filter(node=>!node.closest('[hidden],[aria-hidden="true"],[data-aloft="true"]')&&node.getClientRects().length>0)
        .map(node=>{const r=node.getBoundingClientRect();return{x:r.x,y:r.y,width:r.width,height:r.height};});
      const geometry=surface.current?.geometry();if(geometry && !document.documentElement.dataset.avatarStage){
        // Beside a control being operated, only its head can be picked up: clicks around it belong to that window.
        // Up at the glass she is in front of everything: clicks go through her.
        if(!geometry.through)rectangles.push(geometry.errand&&geometry.head?geometry.head:geometry.hit);
      }
      if(uiOnly!==true&&geometry&&current.placement){const request=++placementRequest,requestedSurface=surface.current,requestedSerial=surfaceSerial(),requestedSceneRevision=sceneRevision;trace('placement.request',{request,surface:requestedSerial,hitX:geometry.hit.x,hitY:geometry.hit.y,hitWidth:geometry.hit.width,hitHeight:geometry.hit.height});void current.placement(geometry,performanceStage.active()||Boolean(surface.current?.sceneActive())).then(value=>{trace('placement.reply',{request,surface:requestedSerial,currentSurface:surfaceSerial(),sameSurface:requestedSurface===surface.current,alive,count:typeof value==='number'?null:value.avatarClicks??null,doubleClicks:typeof value==='number'?null:value.avatarDoubleClicks??null,singleClicks:typeof value==='number'?null:value.avatarSingleClicks??null,cursorX:typeof value==='number'?null:value.cursor?.x??null,cursorY:typeof value==='number'?null:value.cursor?.y??null});if(!alive||requestedSurface!==surface.current||request<=lastPlacementReply)return;lastPlacementReply=request;
        if(typeof value!=='number'){
          if(systemQuiet!==Boolean(value.systemQuiet)){
            systemQuiet=Boolean(value.systemQuiet);
            surface.current?.setQuiet(quiet||systemQuiet);
          }
          if(systemQuiet||value.dismissPerformance||value.panelPosition?.dragging){
            performanceStage.stop();cancelScene();
          }else if(value.windowNotice && layoutAllowed() && !quiet)surface.current?.observeWindow(value.windowNotice);
        }
        const kind=typeof value==='number'?value:value.kind;surface.current?.setPointingTarget(connectedNow.current&&!desktopPending.current&&!goalPending.current&&!stopRequest.current&&currentGoal.current?.state!=='paused'&&desktop.current?.holder!=='human'&&typeof value!=='number'&&value.guidance?.schemaVersion===1&&Boolean(value.guidance.runID && value.guidance.ownerEpoch)&&value.guidance.status==='active'&&Number.isFinite(value.guidance.point?.x)&&Number.isFinite(value.guidance.point?.y)&&belongsToGoal(value.guidance)?value.guidance.point??null:null);updateGuidance(typeof value!=='number'?value.guidance??null:null,typeof value!=='number'?value.visibleViewport:undefined);if(typeof value!=='number'){if(value.errand!==undefined)surface.current?.setErrand(value.errand,value.panelPosition);surface.current?.setSupportSurface(value.supportSurface??null);root.dataset.nativeCursor='true';if(value.spaceTransitions!==undefined)root.dataset.spaceTransitions=String(value.spaceTransitions);if(requestedSceneRevision===sceneRevision&&value.visibleViewport){if(value.panelPosition)surface.current?.setScene({visibleViewport:value.visibleViewport,panelPosition:value.panelPosition});else surface.current?.setViewport(value.visibleViewport);settings.setViewport(value.visibleViewport);}if(value.pointerClick){settings.setPointerClick(value.pointerClick);surface.current?.setPointerClick(value.pointerClick);}if(value.avatarContextClick)settings.setContextClick(value.avatarContextClick);if(requestedSceneRevision===sceneRevision&&value.panelPosition&&!value.visibleViewport)surface.current?.setPanelPosition(value.panelPosition);if(value.avatarClicks!==undefined)surface.current?.setAvatarClicks(value.avatarClicks,value.avatarDoubleClicks,value.avatarSingleClicks);surface.current?.setCursor(value.cursor);settings.setCursor(value.cursor);pointer=value.cursor;performanceStage.pointer(pointer);}surface.current?.setPlacement(kind);root.dataset.placement=String(kind);document.body.dataset.placement=String(kind);}).catch(()=>{trace('placement.rejected',{request,surface:requestedSerial});if(alive&&requestedSurface===surface.current&&request>lastPlacementReply){lastPlacementReply=request;surface.current?.setPointingTarget(null);}});}
      const owner=current;
      void owner.setRegions(rectangles,{width:innerWidth,height:innerHeight}).then(()=>{
        if(!alive||lease.current!==owner)return;
        if(root.dataset.overlayError===regionWarning)delete root.dataset.overlayError;
        if(regionSendHint?.node.title===regionWarning)regionSendHint.node.title=regionSendHint.title;
        regionSendHint=undefined;
      }).catch(()=>{
        if(!alive||lease.current!==owner)return;
        const send=root.querySelector<HTMLButtonElement>('[data-send]');
        if(send&&send.title!==regionWarning)regionSendHint={node:send,title:send.title};
        accessibleError(regionWarning);
      });
    });}
    const publishUi=()=>publish(true);
    const size=new ResizeObserver(publishUi);size.observe(root);
    const mutations=new MutationObserver(publishUi);mutations.observe(root.ownerDocument.body,{subtree:true,childList:true,attributes:true,attributeFilter:['hidden','aria-expanded']});
    root.addEventListener('transitionend',publishUi);
    root.ownerDocument.addEventListener('avatar-ui-layout',publishUi);
    const headScene=(event:Event)=>updateGuidance(currentGuidance.current,(event as CustomEvent).detail?.viewport);
    root.ownerDocument.addEventListener('avatar-scene-layout',headScene);
    window.addEventListener('resize',publish);
    let sceneRevision=0;
    const nativeScene=(event:Event)=>{
      const scene=(event as CustomEvent).detail;
      const box=scene?.visibleViewport,position=scene?.panelPosition;
      if(!alive||!current?.supported||!Number.isSafeInteger(scene?.revision)||scene.revision<=sceneRevision||!box||!position||
        ![box.x,box.y,box.width,box.height,position.x,position.y].every(Number.isFinite)||box.width<=0||box.height<=0||typeof position.dragging!=='boolean')return;
      sceneRevision=scene.revision;
      if(position?.dragging)performanceStage.stop();
      surface.current?.setScene(scene);performanceStage.viewport(box);settings.setViewport(box);publishUi();
    };
    root.ownerDocument.addEventListener('avatar-native-scene',nativeScene);
    const geometryTimer=window.setInterval(publish,250);
    let readingGoal=false,selectionAttempt:string|null=null;
    let goalInspectionNeeded=false;
    function readGoal(){
      if(!alive||!current?.supported||!current.guidanceGoal||readingGoal||goalPending.current)return;
      const owner=current,actual=currentGuidance.current,key=guidanceKey(actual),call=goalCall.current;
      const select=Boolean(actual?.runID&&key!==selectionAttempt&&currentGoal.current?.state!=='paused');
      if(select)selectionAttempt=key;
      readingGoal=true;goalInspectionNeeded=true;
      void owner.guidanceGoal(select?'select':'read',select?{runID:actual!.runID!,ownerEpoch:actual!.ownerEpoch}:undefined)
        .then(result=>{
          const hadGoal=Boolean(currentGoal.current);
          if(!acceptGoal(result,owner,call))return;
          goalInspectionNeeded=Boolean(result.supported&&result.status&&result.status!=='ok'&&result.status!=='foreign');
          if(select&&result.status==='ok'&&currentGoal.current){selectedRun.current=key;setSelectedRunState(key);}
          if((hadGoal||result.status==='ok')&&!currentGoal.current)selectionAttempt=null;
        }).catch(()=>{if(alive&&lease.current===owner)accessibleError('Guidance goal unavailable. Inspecting its native state; no action was repeated.');}).finally(()=>readingGoal=false);
    }
    inspectGoal.current=readGoal;
    let readingDesktop=false;
    const readDesktop=()=>{
      if(!alive||!current?.supported||!current.desktopControl||readingDesktop||desktopPending.current)return;
      const owner=current,call=desktopCall.current;readingDesktop=true;
      void owner.desktopControl('read').then(result=>{if(alive)acceptDesktop(result,owner,call);}).catch(()=>undefined).finally(()=>readingDesktop=false);
    };
    const desktopTimer=window.setInterval(()=>{if(currentGuidance.current||desktop.current?.holder==='human')readDesktop();if(currentGuidance.current||currentGoal.current||goalInspectionNeeded)readGoal();},2000);
    void overlay.acquire().then(next=>{if(!alive){void next.release().catch(()=>undefined);return;}current=next;lease.current=next;
      document.body.dataset.avatarOverlay='true';
      readDesktop();readGoal();
      if(!next.supported)accessibleError(next.reason??'Native overlay unavailable.');
      // Allocate room for the largest avatar and adjacent UI once, on lease
      // admission. Subsequent wheel updates never resize the native WebView.
      if(next.supported){
        resizing=true;
        void next.resize({width:Math.max(innerWidth,3*(420+2*396)),height:Math.max(innerHeight,440+3*(500+2*74))})
          .catch(()=>accessibleError('Avatar overlay could not resize.'))
          .finally(()=>{resizing=false;if(alive)publish();});
      }else publish();
    });
    return()=>{alive=false;lease.current=undefined;currentGuidance.current=null;stopRequest.current=null;desktop.current=null;desktopCall.current++;desktopPending.current=false;currentGoal.current=null;selectedRun.current=null;goalCall.current++;goalPending.current=false;inspectGoal.current=()=>{};surface.current?.setPointingTarget(null);root.removeEventListener('avatar-snapshot',checkPerformance);stage.current=null;window.removeEventListener('keydown',escape);performanceStage.dispose();settings.dispose();window.clearInterval(geometryTimer);window.clearInterval(desktopTimer);cancelAnimationFrame(dragFrame);root.removeEventListener('transitionend',publishUi);root.ownerDocument.removeEventListener('avatar-ui-layout',publishUi);root.ownerDocument.removeEventListener('avatar-scene-layout',headScene);root.ownerDocument.removeEventListener('avatar-native-scene',nativeScene);root.removeEventListener('pointerdown',pointerDown);root.removeEventListener('pointermove',pointerMove);root.removeEventListener('pointerup',pointerEnd);root.removeEventListener('pointercancel',pointerEnd);if(drag&&drag.node.hasPointerCapture(drag.id))drag.node.releasePointerCapture(drag.id);size.disconnect();mutations.disconnect();cancelAnimationFrame(frame);window.removeEventListener('resize',publish);document.body.removeAttribute('data-avatar-overlay');void current?.release().catch(()=>undefined);};
  },[overlay,presentation]);
  useEffect(()=>{if(!connected){
    layoutRevision.current++;
    stage.current?.stop();
    surface.current?.sceneAction(null);
  }},[connected]);
  useEffect(()=>{
    if(!subscribeToSpeech)return;
    let alive=true,stop:(()=>void)|undefined;
    void subscribeToSpeech(cue=>{if(alive)surface.current?.speak(cue);}).then(unsubscribe=>{if(alive)stop=unsubscribe;else unsubscribe();}).catch(()=>undefined);
    return()=>{alive=false;stop?.();};
  },[subscribeToSpeech]);
  useEffect(()=>{
    if(!subscribeToMotion)return;
    let alive=true,stop:(()=>void)|undefined,backgroundTimer:number|undefined;
    void subscribeToMotion(request=>{
      const current=surface.current;
      if(!current)throw new Error('The avatar is still loading.');
      layoutRevision.current++;
      if(request.kind==='drive'){
        // Work under way outranks a presentation. Nothing here waits for her.
        stage.current?.stop();
        return current.drive({stage:request.stage as import('./driveStage.js').DriveStep['stage'],action:String(request.action??''),direction:request.direction,found:request.found===true,precise:request.precise===true});
      }
      if(request.kind==='stop'){stage.current?.stop();current.stopMotion();return {stopped:true};}
      stage.current?.stop();
      if(request.kind==='background'){
        window.clearTimeout(backgroundTimer);
        const known=request.work&&(Object.hasOwn(OWN_WORK,request.work)||Object.hasOwn(OWN_MOMENTS,request.work));
        const work=known?request.work as OwnWork|OwnMoment:null;
        current.setBackgroundWork(work);
        if(work)backgroundTimer=window.setTimeout(()=>surface.current?.setBackgroundWork(null),Math.min(3600,Math.max(10,request.seconds??600))*1000);
        return {background:work};
      }
      return current.playMotion({name:request.name,motion:request.motion,seconds:request.seconds??undefined});
    }).then(unsubscribe=>{if(alive)stop=unsubscribe;else unsubscribe();}).catch(()=>undefined);
    return()=>{alive=false;stop?.();window.clearTimeout(backgroundTimer);};
  },[subscribeToMotion]);
  useEffect(()=>{
    if(!subscribeToMenu)return;
    const rootSend=()=>container.current?.querySelector<HTMLButtonElement>('[data-send]');
    let alive=true;let unsubscribe:(()=>void)|undefined;
    const loadAnimation=(kind:TraySlot)=>overlay.readSelectedAnimation(kind).then(bytes=>{if(alive)return surface.current?.loadAnimation(new File([bytes],kind+'.fbx'),kind);});
    const loadBytes=async(bytes:ArrayBuffer,name:string)=>{if(!alive)return;await surface.current?.loadModel(new File([bytes],name));await Promise.allSettled(TRAY_SLOTS.map(loadAnimation));};
    // The person's chosen VRM from app storage. No model ships with Avatar, so
    // without one the overlay shows a prompt to choose a .vrm file.
    const loadSelected=()=>overlay.readSelectedModel().then(async bytes=>{await loadBytes(bytes,'SelectedAvatar.vrm');if(alive){setNeedsModel(false);setModelPrompt('');}},error=>{if(alive)setNeedsModel(true);throw error;});
    void loadSelected().catch(()=>undefined);
    void subscribeToMenu(action=>{
      if(!alive)return;
      if(action.startsWith('animation-selected:')){const kind=action.slice(19);if((TRAY_SLOTS as readonly string[]).includes(kind))void loadAnimation(kind as TraySlot).catch(error=>{const send=rootSend();if(send)send.title=String(error);});}
      if(action==='wave'){stage.current?.stop();surface.current?.wave();}
      if(action==='model-selected')void loadSelected().catch(error=>{const send=container.current?.querySelector<HTMLButtonElement>('[data-send]');if(send)send.title=error instanceof Error?error.message:'Selected model could not load.';});
    }).then(stop=>{if(alive)unsubscribe=stop;else stop();});
    return()=>{alive=false;unsubscribe?.();};
  },[overlay,subscribeToMenu]);
  useEffect(()=>{
    let alive=true,pending=false;
    const update=()=>{if(!readCursor||pending||document.hidden||container.current?.dataset.nativeCursor==='true')return;pending=true;void readCursor().then(position=>{if(alive)surface.current?.setCursor(position);}).catch(()=>{if(alive)surface.current?.setCursor(null);}).finally(()=>pending=false);};
    // Local hover responds immediately; native placement samples continue tracking outside the panel.
    const local=(event:PointerEvent)=>{surface.current?.setCursor({x:event.clientX,y:event.clientY});};
    window.addEventListener('pointermove',local);const timer=window.setInterval(update,150);update();
    return()=>{alive=false;window.clearInterval(timer);window.removeEventListener('pointermove',local);surface.current?.setCursor(null);};
  },[readCursor]);
  const presented=guidance&&(!goalState||selectedRunState===guidanceKey(guidance))?guidance:null;
  return <div ref={container} className="avatar-extension avatar-minimal">
    {needsModel&&<div className="avatar-model-prompt" data-overlay-region role="dialog" aria-label="Choose an avatar model">
      <p className="avatar-model-prompt__title">Choose a character for your desktop</p>
      <p>Avatar shows any VRM model you own or have permission to use, such as one from VRoid Hub.</p>
      <button type="button" onClick={()=>{setModelPrompt('');void (lease.current?.settingsAction('avatar-model')??Promise.reject(new Error('Overlay unavailable.'))).catch(()=>setModelPrompt('Open the Avatar tray menu and choose “Choose VRM…”.'));}}>Choose a VRM file…</button>
      {modelPrompt&&<p role="status">{modelPrompt}</p>}
    </div>}
    {(guidance||goalState||desktopState?.holder==='human')&&renderGuidanceControls&&<div ref={controls} className="avatar-guidance-controls" data-overlay-region aria-label="Computer guidance controls">
      {renderGuidanceControls({onStop,canStop:Boolean(goalState?.goalID||guidance?.runID),canTakeover:Boolean(presented?.runID&&goalState?.state!=='paused'&&!goalControl.pending),pending:goalControl.pending||Boolean(stopState?.key===guidanceKey(guidance)&&stopState?.pending),feedback:goalControl.feedback||controlState.feedback||(stopState?.key===guidanceKey(guidance)?stopState?.feedback??'':''),instruction:desktopState?.holder==='human'?(desktopState.owned?'You have desktop control. Hand back when you’re ready.':'Another controller has desktop control.'):goalState?.state==='paused'?'Work is paused. Resume when you’re ready.':presented?.status==='reobserve_required'?'The target changed. Waiting for a fresh observation.':presented?.instruction??'Waiting for the next observed step.',onTakeover:()=>onDesktopControl('takeover'),onHandback:()=>onDesktopControl('handback'),desktopSupported:desktopState?.supported===true,humanControl:desktopState?.holder==='human',ownsControl:desktopState?.owned===true,controlPending:controlState.pending,onPause:()=>onGoalControl('pause'),onResume:()=>onGoalControl('resume'),canPause:goalState?.state==='active',canResume:goalState?.state==='paused',goalPending:goalControl.pending})}
    </div>}
    <AvatarPresentation presentation={presentation} navigation={navigation} createRenderer={createRenderer} minimal externalApproval={externalApproval} renderApproval={renderApproval} renderReports={renderReports} renderMarkdown={renderMarkdown} canSend={connected} onSurface={value=>{surface.current=value;}}/>
  </div>;
}
