import {chatFrames} from "./chatFrames.js";
import {createRoot} from 'react-dom/client';
import {Button} from '../design/button.js';
import '../design/desktop.css';
import {invoke} from '@tauri-apps/api/core';
import {emitTo,listen} from '@tauri-apps/api/event';
import {cursorPosition} from '@tauri-apps/api/window';
import {connectPersonaPresentation} from '@assistant/core/presentation';
import {createPresentationFrontendPort} from '../presentationFrontendBridge.js';
import {mountAvatarFrontend} from '../../../../experiments/avatar-feasibility/src/avatarFrontend.js';
import {NativeAvatarPresentation,type AvatarMotionRequest} from '../../../../experiments/avatar-feasibility/src/NativeAvatarPresentation.js';
import {createNativeOverlay} from '../../../../experiments/avatar-feasibility/src/nativeOverlay.js';
import {mountAvatarRenderer} from '../../../../experiments/avatar-feasibility/src/renderer.js';
import {NativeSetupNotice} from '../components/NativeSetupNotice.js';
import {renderAvatarApproval} from './avatarApprovals.js';
import {renderAvatarMarkdown} from './avatarMarkdown.js';
import {ReportLinks} from '@assistant/beautiful-ui/site/BeautifulMessage';
import {AssistantCallPanel} from '@assistant/ui';
import {openNativeReport} from '../tauriBridge.js';
import {subscribeVoiceLevel} from '../voiceLevel.js';
import {initializeAppearance} from '../appearance.js';
import {mountAvatarFloatingPanel} from '../../../../experiments/avatar-feasibility/src/floatingPanel.js';
initializeAppearance();
document.documentElement.style.background='transparent';document.body.style.background='transparent';
import { setPersonality, type PersonalityStyle } from "../../../../experiments/avatar-feasibility/src/personality.js";
for (const event of ["pointerdown", "wheel", "keydown"]) {
  window.addEventListener(event, () => {
    void invoke("assistant_desktop_activity_mark", {source:"overlay"}).catch(() => {});
  }, true);
}
void listen<PersonalityStyle>("assistant-avatar-mind", event => setPersonality(event.payload))
  .then(() => invoke<PersonalityStyle>("assistant_desktop_mind_style"))
  .then(setPersonality).catch(() => {});
const overlay=createNativeOverlay(invoke);
const setupPanel=document.createElement('div');setupPanel.setAttribute('data-overlay-region','');
Object.assign(setupPanel.style,{position:'fixed',top:'calc(24px + env(safe-area-inset-top))',right:'calc(24px + env(safe-area-inset-right))',width:'340px',maxWidth:'calc(100vw - 48px - env(safe-area-inset-left) - env(safe-area-inset-right))',zIndex:'30',overflowY:'auto',overscrollBehavior:'contain'});
document.getElementById('app')!.parentElement!.append(setupPanel);const stopSetupPlacement=mountAvatarFloatingPanel(setupPanel);const setupRoot=createRoot(setupPanel);setupRoot.render(<NativeSetupNotice onConfigureModels={()=>{
 void invoke('plugin:assistant-avatar-overlay|settings_action',{id:'assistant-open'}).then(()=>emitTo('main','assistant://open-model-settings')).catch(()=>undefined);
}}/>);
const subscribeToMenu=(listener:(action:string)=>void)=>listen<string>('avatar-menu',event=>listener(event.payload),{target:{kind:'WebviewWindow',label:'avatar'}});
const subscribeToSpeech=(listener:(cue:unknown)=>void)=>listen<unknown>('assistant-avatar-speech',event=>listener(event.payload));
// `avatar motion …` / `avatar background …`: the desktop waits for this window's answer.
const subscribeToMotion=(handler:(request:AvatarMotionRequest)=>unknown)=>listen<AvatarMotionRequest&{id:string}>('assistant-avatar-motion',event=>{
 const request=event.payload;let result:unknown=null,error:string|null=null;
 try{result=handler(request)??null;}catch(caught){error=caught instanceof Error?caught.message:String(caught);}
 void invoke('assistant_desktop_ctl_ui_reply',{id:request.id,result,error}).catch(()=>undefined);
});
const readCursor=async()=>{const p=await cursorPosition();return{x:p.x/window.devicePixelRatio-window.screenX,y:p.y/window.devicePixelRatio-window.screenY};};
const client=await connectPersonaPresentation(createPresentationFrontendPort('avatar'),{client:crypto.randomUUID(),createCommandId:()=>crypto.randomUUID()});
const callPanel=document.createElement('div');callPanel.setAttribute('data-overlay-region','');
Object.assign(callPanel.style,{position:'fixed',zIndex:'35'});
document.getElementById('app')!.parentElement!.append(callPanel);
const stopCallPlacement=mountAvatarFloatingPanel(callPanel,292,'call'),callRoot=createRoot(callPanel);
function renderCall(){
 const call=client.presentation.getSnapshot().call;
 const control=(action:'end'|'mute'|'audio')=>{
  if(!call?.sessionId)return;
  const command=action==='end'?{kind:'call_control' as const,action,sessionId:call.sessionId}
   :{kind:'call_control' as const,action,sessionId:call.sessionId,enabled:action==='mute'?!call.muted:call.speaker===false};
  void client.presentation.dispatch(command).catch(()=>undefined);
 };
 callRoot.render(call&&(call.active||call.error)?<AssistantCallPanel compact state={call} level={subscribeVoiceLevel} onHangUp={()=>control('end')} onMute={()=>control('mute')} onSpeaker={()=>control('audio')}/>:null);
}
renderCall();const stopCall=client.presentation.subscribe(renderCall);
const createRenderer:typeof mountAvatarRenderer=host=>{
 const frames=window.BroadcastChannel ? chatFrames() : undefined;
 const renderer=mountAvatarRenderer(host,frames?.draw);
 const stopReplay=listen('avatar-replay-reactions',()=>renderer.replayReactions?.());
 const stopVisibility=listen<boolean>('avatar-visibility',event=>renderer.setShown?.(event.payload));
 let modelLoad=new AbortController();
 const welcome=document.createElement('div');welcome.setAttribute('data-overlay-region','');
 Object.assign(welcome.style,{position:'absolute',top:'70px',left:'40px',width:'340px',maxWidth:'calc(100vw - 80px)',zIndex:'20'});
 host.parentElement!.append(welcome);const welcomeRoot=createRoot(welcome);
 welcomeRoot.render(<section className="grid gap-3 rounded-xl border border-border bg-popover p-4 text-sm text-foreground shadow-popover"><header className="grid gap-0.5"><h2 className="text-base font-semibold leading-6">Welcome to Avatar</h2><p className="text-xs text-muted-foreground">Bring a character to your desktop.</p></header><p className="text-muted-foreground">Choose a self-contained VRM model, then open Avatar to sign in and configure your model connection.</p><div className="flex flex-wrap gap-2"><Button onClick={()=>void invoke('plugin:assistant-avatar-overlay|settings_action',{id:'avatar-model'})}>Choose VRM</Button><Button variant="outline" onClick={()=>void invoke('plugin:assistant-avatar-overlay|settings_action',{id:'assistant-open'})}>Set up Avatar</Button></div></section>);
 return {...renderer,async loadModel(file:File){modelLoad.abort();const current=new AbortController();modelLoad=current;const loaded=await renderer.loadModel(file);if(loaded&&!current.signal.aborted)welcome.hidden=true;return loaded;},dispose(){void stopReplay.then(stop=>stop());void stopVisibility.then(stop=>stop());frames?.dispose();modelLoad.abort();welcomeRoot.unmount();welcome.remove();renderer.dispose();}};
};
const renderGuidanceControls=({onStop,pending,feedback,instruction,canStop,canTakeover,onTakeover,onHandback,desktopSupported,humanControl,ownsControl,controlPending,onPause,onResume,canPause,canResume,goalPending}:import('../../../../experiments/avatar-feasibility/src/NativeAvatarPresentation.js').GuidanceControlProps)=><section aria-label="Computer guidance" className="grid gap-2 rounded-xl border border-border bg-popover p-3 text-sm text-foreground shadow-popover">
 <h2 className="text-sm font-medium">Computer guidance</h2><div className="flex flex-wrap items-center gap-2">
 {canPause&&<Button size="sm" variant="outline" onClick={onPause} disabled={goalPending}>Pause</Button>}
 {canResume&&<Button size="sm" onClick={onResume} disabled={goalPending||humanControl}>Resume</Button>}
 {desktopSupported&&(humanControl?<Button size="sm" onClick={onHandback} disabled={controlPending||!ownsControl}>Hand back</Button>:canTakeover&&<Button size="sm" onClick={onTakeover} disabled={controlPending}>Take over</Button>)}
 {canStop&&<Button size="sm" variant="outline" onClick={onStop} disabled={pending}>Stop</Button>}</div>
 {instruction&&<p className="whitespace-normal break-words" aria-live="polite">{instruction}</p>}
 {feedback&&<p role="status" className="text-xs text-muted-foreground">{feedback}</p>}
</section>;
const renderReports:import('../../../../experiments/avatar-feasibility/src/avatarChat.js').RenderAvatarReports=(host,reports)=>{
 const root=createRoot(host);root.render(<ReportLinks reports={reports} open={openNativeReport}/>);return()=>root.unmount();
};
const options={renderApproval:renderAvatarApproval,renderReports,renderMarkdown:renderAvatarMarkdown,renderGuidanceControls,presentation:client.presentation,overlay,createRenderer,subscribeToMenu,subscribeToSpeech,subscribeToMotion,readCursor,navigation:{openChat:()=>client.navigate('chat'),openApproval:()=>client.navigate('approval'),openPermissions:()=>client.navigate('permissions')}};
const root=mountAvatarFrontend(document.getElementById('app')!,{...options,connected:client.presentation.getSnapshot().promptReadiness?.state==='ready'});
const unsubscribe=client.presentation.subscribe(()=>root.render(<NativeAvatarPresentation {...options} connected={client.presentation.getSnapshot().promptReadiness?.state==='ready'}/>));
window.addEventListener('pagehide',()=>{unsubscribe();stopCall();stopCallPlacement();callRoot.unmount();callPanel.remove();stopSetupPlacement();setupRoot.unmount();setupPanel.remove();root.unmount();void client.close();},{once:true});
