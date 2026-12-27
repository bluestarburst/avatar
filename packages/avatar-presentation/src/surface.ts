import { avatarUiScale, mountAvatarUiScalePreview } from './avatarUiScale.js';
import { createAvatarUiScalePreference } from './chatState.mjs';
import { findCancellableConversationRun, type AssistantPresentation, type AssistantPresentationSnapshot } from '../../../packages/core/src/presentation.js';
import { mountAvatarApproval, type RenderAvatarApproval } from './avatarApproval.js';
import type { OwnMoment, OwnWork } from './motionScript.mjs';
import { mountAvatarRenderer, type AvatarRenderer } from './renderer.js';
import { avatarComposerMarkup, mountAvatarChat, type RenderAvatarReports, type RenderAvatarMarkdown } from './avatarChat.js';

export interface AvatarNavigation { openChat?(): void; openApproval?(): void }

/** Binds only to an already initialized shared controller facade. */
export function mountAvatarSurface(
  root: HTMLElement,
  presentation: AssistantPresentation,
  navigation: AvatarNavigation,
  createRenderer: typeof mountAvatarRenderer = mountAvatarRenderer,
  options: { minimal?: boolean; canSend?: boolean; externalApproval?: boolean; renderApproval?:RenderAvatarApproval; renderReports?:RenderAvatarReports; renderMarkdown?:RenderAvatarMarkdown } = {},
) {
  root.classList.add('assistant-avatar-host');
  root.classList.toggle('avatar-minimal',Boolean(options.minimal));
  root.innerHTML = `<section class="companion" aria-label="Assistant avatar">
    <div class="bubble" role="status" aria-live="polite"><span class="status-dot"></span><span data-status>Ready when you are</span></div>
    <div class="stage" data-stage aria-label="Your 3D avatar"></div>
    <div class="empty-model" data-empty><span class="model-outline" aria-hidden="true">◇</span><p>Bring your character</p><p class="hint">Choose a VRM model you own or have permission to use.</p></div>
    <p class="notice" data-notice role="status"></p>
    <div class="controls">
      <label class="model-button">Choose VRM<input type="file" accept=".vrm" data-model></label>
      <button data-wave>Wave</button><button data-chat>Chat</button><button data-approval hidden>Review request</button>${options.minimal?'':'<button data-cancel hidden>Stop</button>'}
    </div>
    ${options.minimal?avatarComposerMarkup:'<form class="prompt" data-prompt><label class="sr-only" for="avatar-prompt">Message Assistant</label><input id="avatar-prompt" autocomplete="off" maxlength="16000" placeholder="Say something…" required><button data-send>Send</button></form>'}
  </section>`;
  const element = <T extends HTMLElement>(selector: string) => root.querySelector<T>(selector)!;
  if(options.minimal) for(const node of Array.from(root.querySelectorAll<HTMLElement>('.bubble,.empty-model,.notice,.controls')))node.hidden=true;
  let renderer: AvatarRenderer;
  try { renderer = createRenderer(element('[data-stage]')); }
  catch { root.textContent = '3D rendering is unavailable in this window.'; throw new Error('Avatar renderer could not initialize.'); }
  const labels = { idle: 'Ready when you are', thinking: 'Thinking…', working: 'Working on it…', approval: 'Your decision is needed', error: 'Open chat to review the issue' };
  let alive = true;
  let pending = false;
  let canSend = options.canSend !== false;
  let selectedModel = 0;
  const eventController = new AbortController();
  const eventOptions = { signal: eventController.signal };
  // Local composer activity only. No key values or text enter the director.
  element('#avatar-prompt').addEventListener('input',()=>renderer.typing?.(),eventOptions);
  const callButton=root.querySelector<HTMLButtonElement>('[data-call]');
  callButton?.addEventListener('click',()=>{
    const call=presentation.getSnapshot().call;
    if(!call)return;
    void presentation.dispatch(call.active&&call.sessionId?{kind:'call_control',action:'end',sessionId:call.sessionId}:{kind:'call_control',action:'start'})
      .catch(error=>notice(error instanceof Error?error.message:'Could not start the call.'));
  },eventOptions);
  const uiPreference=createAvatarUiScalePreference(()=>root.ownerDocument.defaultView!.localStorage);
  root.dataset.uiScale=String(uiPreference.current);avatarUiScale(root);
  let headAnchor:{x:number;y:number;width:number;height:number}|undefined,wasHeadReady:boolean|undefined;
  const geometry=()=>{
    const value=renderer.geometry?.();if(!value)return value;
    const head=value.head;
    if(head&&(!headAnchor||value.headReady===false||wasHeadReady===false||value.headReady===undefined&&Math.hypot(head.x-headAnchor.x,head.y-headAnchor.y)>8||Math.abs(head.width-headAnchor.width)>2))headAnchor={...head};
    wasHeadReady=value.headReady;
    return {...value,head:head?headAnchor:undefined};
  };
  const chat=options.minimal?mountAvatarChat(root,geometry,canSend,options.renderReports,options.renderMarkdown):undefined;
  const approvalOptions={geometry,canDecide:canSend,navigation,renderApproval:options.renderApproval};
  const approval=options.minimal&&!options.externalApproval?mountAvatarApproval(root,presentation,approvalOptions):undefined;
  const stopGeometry=renderer.observeGeometry?.(()=>{if(!alive)return;chat?.layout();approval?.layout();root.dispatchEvent(new root.ownerDocument.defaultView!.Event('avatar-ui-layout',{bubbles:true}));});
  const wheelScope=root.closest<HTMLElement>('.avatar-extension')??root;
  const view=root.ownerDocument.defaultView!;
  const scalePreview=mountAvatarUiScalePreview(root);
  let scaleFrame=0,saveScaleTimer:number|undefined,avatarDelta=0,uiDelta=0;
  const flushScale=()=>{
    scaleFrame=0;if(!alive)return;
    if(avatarDelta){renderer.distanceByWheel?.(avatarDelta);avatarDelta=0;}
    if(uiDelta){scalePreview.preview(uiPreference.wheel(uiDelta,false));uiDelta=0;}
    else {chat?.layout();approval?.layout();}
    root.dispatchEvent(new view.Event('avatar-ui-layout',{bubbles:true}));
  };
  root.ownerDocument.addEventListener('wheel',event=>{
    if(!event.shiftKey)return;
    const target=event.target as Element|null;
    const overAvatar=element('[data-stage]').contains(target);
    const uiRegion=target?.closest?.('[data-overlay-region],.bubble,.empty-model,.notice,.controls,.prompt');
    const overUi=uiRegion&&(wheelScope.contains(uiRegion)||root.ownerDocument.body.dataset.avatarOverlay==='true');
    if(!overAvatar&&!overUi)return;
    event.preventDefault();if(root.dataset.uiDragging||root.ownerDocument.body.dataset.avatarUiDragging)return;
    const unit=event.deltaMode===1?16:event.deltaMode===2?root.clientHeight:1;
    const delta=(Math.abs(event.deltaX)>Math.abs(event.deltaY)?event.deltaX:event.deltaY)*unit;
    if(overAvatar)avatarDelta+=delta;else uiDelta+=delta;
    if(!scaleFrame)scaleFrame=view.requestAnimationFrame(flushScale);
    if(saveScaleTimer!==undefined)view.clearTimeout(saveScaleTimer);
    saveScaleTimer=view.setTimeout(()=>{saveScaleTimer=undefined;if(scaleFrame){view.cancelAnimationFrame(scaleFrame);flushScale();}scalePreview.finish();root.dataset.uiScale=String(uiPreference.current);avatarUiScale(root);chat?.layout();approval?.layout();uiPreference.save();root.dispatchEvent(new view.Event('avatar-ui-layout',{bubbles:true}));},180);
  },{...eventOptions,passive:false});
  function cancellationTarget(snapshot: AssistantPresentationSnapshot) {
    const id = snapshot.workspace.activeConversationId ?? snapshot.activity.conversationId;
    const projection = id ? snapshot.workspace.projections?.[id] : undefined;
    if (projection) {
      const run = findCancellableConversationRun(projection.runs);
      return run ? { conversationId: id!, runId: run.runId, interrupted: run.state === 'interrupted' } : undefined;
    }
    // Presentation v1 also supports consumers that supply only active activity.
    return snapshot.activity.conversationId && snapshot.activity.runId && ['working','thinking'].includes(snapshot.activity.phase)
      ? { conversationId: snapshot.activity.conversationId, runId: snapshot.activity.runId, interrupted: false } : undefined;
  }
  function render() {
    if (!alive) return;
    const snapshot = presentation.getSnapshot();
    root.dispatchEvent(new view.Event('avatar-snapshot',{bubbles:true}));
    if (snapshot.contractVersion !== 1) throw new Error('Unsupported Assistant presentation version.');
    const id = snapshot.workspace.activeConversationId ?? snapshot.activity.conversationId;
    const projection = id ? snapshot.workspace.projections?.[id] : undefined;
    const stream = projection?.streaming?.at(-1);
    const last = projection?.messages?.at(-1);
    renderer.observeConversation?.(id ?? undefined, stream && (last?.messageId !== stream.messageId || last.status === 'streaming')
      ? { messageId: stream.messageId, text: stream.text, role: 'assistant' } : last);
    renderer.update(snapshot.activity.phase,{toolId:snapshot.activity.toolId??null});
    const target = cancellationTarget(snapshot);
    element('[data-status]').textContent = target?.interrupted ? 'Response interrupted; outcome unknown.' : labels[snapshot.activity.phase];
    element('[data-approval]').hidden = snapshot.activity.phase !== 'approval' || !navigation.openApproval;
    element('[data-cancel]').hidden = !snapshot.capabilities.cancelRun || !target;
    root.dataset.phase = snapshot.activity.phase;
    if(callButton){
      callButton.hidden=!snapshot.call;
      callButton.disabled=Boolean(!snapshot.call?.active&&(!canSend||snapshot.call?.pending));
      callButton.setAttribute('aria-label',snapshot.call?.active?'Hang up call':'Start call');
      callButton.setAttribute('aria-pressed',String(Boolean(snapshot.call?.active)));
    }
    chat?.update(snapshot);
    approval?.update();
    focusApproval();
  }
  let highlighted:HTMLElement|null=null;
  /** The avatar turns to, and briefly points at, a visible approval card. */
  function focusApproval(){
    const card=presentation.getSnapshot().activity.phase==='approval'?root.ownerDocument.querySelector<HTMLElement>('[data-approval-panel]:not([hidden]),[data-approval-review]:not([hidden])'):null;
    const rect=card?.getBoundingClientRect();
    // She highlights the card she points at: a soft pulsing ring for a few seconds.
    if(card&&card!==highlighted){highlighted?.classList.remove('avatar-highlight');card.classList.add('avatar-highlight');}
    if(!card)highlighted?.classList.remove('avatar-highlight');
    highlighted=card;
    renderer.setUiFocus?.(rect&&rect.width>0&&rect.height>0?{x:rect.x+rect.width/2,y:rect.y+rect.height/2}:null);
  }
  root.ownerDocument.addEventListener('avatar-ui-layout',focusApproval,eventOptions);
  function notice(text: string) { if (alive) element('[data-notice]').textContent = text; }
  element('[data-chat]').hidden = !navigation.openChat;
  element('[data-chat]').addEventListener('click', () => navigation.openChat?.(), eventOptions);
  element('[data-approval]').addEventListener('click', () => navigation.openApproval?.(), eventOptions);
  element('[data-wave]').addEventListener('click', () => renderer.wave(), eventOptions);
  // Touch reactions: native overlays report avatar clicks by counter; others use DOM clicks on the body.
  let avatarClickCount:number|undefined;
  element('[data-stage]').addEventListener('click',event=>{
    if(root.dataset.nativeAvatarClicks==='true')return;
    const hit=renderer.geometry?.()?.hit;
    if(hit&&event.clientX>=hit.x&&event.clientX<=hit.x+hit.width&&event.clientY>=hit.y&&event.clientY<=hit.y+hit.height)renderer.touch?.({x:event.clientX,y:event.clientY});
  },eventOptions);
  element('[data-cancel]').addEventListener('click', () => {
    const snapshot = presentation.getSnapshot();
    const target = cancellationTarget(snapshot);
    if (snapshot.capabilities.cancelRun && target) {
      void presentation.dispatch({ kind: 'cancel_run', conversationId: target.conversationId, runId: target.runId }).catch((error) => notice(error instanceof Error ? error.message : 'Could not request cancellation.'));
    }
  }, eventOptions);
  element<HTMLInputElement>('[data-model]').addEventListener('change', (event) => {
    const file = (event.target as HTMLInputElement).files?.[0];
    if (!file) return;
    const selection = ++selectedModel;
    notice('Loading your avatar…');
    void renderer.loadModel(file).then((loaded) => {
      if (loaded && alive && selection === selectedModel) { element('[data-empty]').hidden = true; notice(''); }
    }).catch((error) => { if (selection === selectedModel) notice(error instanceof Error ? error.message : 'Could not load this model.'); });
  }, eventOptions);
  element<HTMLFormElement>('[data-prompt]').addEventListener('submit', (event) => {
    event.preventDefault();
    if (pending || !canSend) return;
    const input = element<HTMLInputElement|HTMLTextAreaElement>('#avatar-prompt');
    const submittedValue = input.value;
    const text = submittedValue.trim();
    if (!text) return;
    const snapshot = presentation.getSnapshot();
    pending = true;
    const send = element<HTMLButtonElement>('[data-send]');
    send.disabled = true;
    // dispatch completion follows the shared controller; it does not mean execution completed.
    void presentation.dispatch({ kind: 'submit_prompt', text, conversationId: snapshot.activity.conversationId ?? undefined })
      .then(() => { if (alive) { if(input.value===submittedValue){input.value = '';chat?.layout();} notice('Message submitted. Open chat for delivery status.'); } })
      .catch((error) => notice(error instanceof Error ? error.message : 'Could not submit the message.'))
      .finally(() => { pending = false; if (alive) updateReadiness(); });
  }, eventOptions);
  const send=element<HTMLButtonElement>('[data-send]');
  const disconnectedTitle='No agent connected. Sign in and connect Assistant to send.';
  function updateReadiness() {
    send.disabled=pending||!canSend;
    if(callButton){const call=presentation.getSnapshot().call;callButton.disabled=!call?.active&&(!canSend||Boolean(call?.pending));}
    if(!canSend)send.title=disconnectedTitle;
    else if(send.title===disconnectedTitle)send.removeAttribute('title');
    approvalOptions.canDecide=canSend;approval?.update();
  }
  updateReadiness();
  const unsubscribe = presentation.subscribe(render);
  render();
  return {
    setCanSend(value:boolean) {if(!alive)return;canSend=value;updateReadiness();},
    wave: () => renderer.wave(),
    setQuiet:(value:boolean)=>renderer.setQuiet?.(value),
    setAppearance:(value:'drawn'|'model')=>renderer.setAppearance?.(value),
    appearance:()=>renderer.appearance?.(),
    canReachPoint:(point:{x:number;y:number},side?:import('./performance.js').ReplyEdgeSide)=>renderer.canReachPoint?.(point,side)??true,
    onScreen:()=>renderer.onScreen?.()??true,
    whim:()=>renderer.whim?.()??null,
    observeWindow:(change:import('./life.js').Observation)=>renderer.observeWindow?.(change),
    setPerformance:(cue:import('./performance.js').StageCue|null)=>renderer.setPerformance?.(cue),
    setCursor:(value:{x:number;y:number}|null)=>{renderer.setCursor?.(value);chat?.cursor(value);},
    setPointingTarget:(value:{x:number;y:number}|null)=>renderer.setPointingTarget?.(value),
    setFront:(value:{x:number;y:number;width:number;height:number}|null)=>renderer.setFront?.(value),
    motionTime:(name:string)=>renderer.motionTime?.(name)??0,
    handContact:(side:'left'|'right')=>{
      const p=renderer.handContact?.(false,side),box=element('[data-stage]').getBoundingClientRect();
      return p&&{x:p.x+box.x,y:p.y+box.y};
    },
    setErrand:(value:import('./driveStage.js').Errand|null,panel?:{x:number;y:number})=>renderer.setErrand?.(value,panel),
    drive:(step:import('./driveStage.js').DriveStep)=>renderer.drive?.(step)??{shown:false},
    setSupportSurface:(value:import('./hairSurfaceOcclusion.js').SupportSurface|null)=>renderer.setSupportSurface?.(value),
    setViewport:(value:{x:number;y:number;width:number;height:number})=>{renderer.setViewport?.(value);chat?.viewport(value);approval?.viewport(value);},
    setPointerClick:(value:{revision:number;x:number;y:number})=>approval?.pointerClick(value),
    setAvatarClicks:(value:number,doubleClicks?:number,singleClicks?:number)=>{if(avatarClickCount!==undefined&&value!==avatarClickCount)renderer.touch?.();avatarClickCount=value;chat?.avatarClicks(value,doubleClicks,singleClicks);},
    setScene:(value:{visibleViewport:{x:number;y:number;width:number;height:number};panelPosition:{x:number;y:number;dragging:boolean};motion?:import('./renderer.js').LocomotionState|null;depth?:number})=>{renderer.setViewport?.(value.visibleViewport);renderer.setPanelMotion?.(value.panelPosition);if(value.depth!==undefined)renderer.setSeatDepth?.(value.depth);if('motion' in value)renderer.setLocomotion?.(value.motion??null);chat?.scene(value);approval?.viewport(value.visibleViewport);},
    setPanelPosition:(value:{x:number;y:number;dragging:boolean})=>{renderer.setPanelMotion?.(value);chat?.panelPosition(value);},
    speak:(cue:unknown)=>renderer.speak?.(cue),
    playMotion:(spec:{name?:string;motion?:unknown;seconds?:number})=>{if(!renderer.playMotion)throw new Error('Motions are unavailable in this renderer.');return renderer.playMotion(spec);},
    stopMotion:()=>renderer.stopMotion?.(),
    setBackgroundWork:(kind:OwnWork|OwnMoment|null)=>renderer.setBackgroundWork?.(kind),
    setSeated:(value:boolean)=>renderer.setSeated?.(value),
    setPlacement:(kind:number)=>{if(renderer.setPlacement)renderer.setPlacement(kind);else renderer.setSeated?.(kind>0);approval?.layout();},
    geometry,
    loadAnimation:(file:File,kind:import('./retarget.js').AnimationKind)=>renderer.loadAnimation?.(file,kind)??Promise.reject(new Error('Animation import unavailable.')),
    loadModel: (file: File) => renderer.loadModel(file).then((loaded) => { if (loaded && alive) element('[data-empty]').hidden = true; return loaded; }),
    dispose() { if (!alive) return; alive = false; unsubscribe(); eventController.abort();view.cancelAnimationFrame(scaleFrame);if(saveScaleTimer!==undefined){view.clearTimeout(saveScaleTimer);uiPreference.save();}stopGeometry?.();scalePreview.dispose();chat?.dispose();approval?.dispose(); renderer.dispose(); root.replaceChildren(); root.classList.remove('assistant-avatar-host','avatar-minimal'); }
  };
}

export type AvatarSurface = ReturnType<typeof mountAvatarSurface>;
