import { avatarUiScale, unscaleRect } from './avatarUiScale.js';
import type {ApprovalChoice,AssistantPresentation,AssistantPresentationSnapshot} from '@assistant/core/presentation';
import {headPanelLayout} from './settingsState.mjs';

type Rect={x:number;y:number;width:number;height:number};
type Approval=AssistantPresentationSnapshot['workspace']['projections'][string]['approvals'][number];
type Navigation={openApproval?():void;openPermissions?():void};
export type AvatarApprovalCard={title:string;detail:string;command?:string|null;onAllowSession?():void;onAllowAlways?():void;onApprovalSettings?():void;busy:boolean;onAllow():void;onDeny():void;onRetry?():void;retrying?:boolean};
export type RenderAvatarApproval=(host:HTMLElement)=>{update(card:AvatarApprovalCard):void;dispose():void};
const identity=(approval:Approval)=>JSON.stringify([approval.conversationId,approval.runId,approval.permissionRequestId]);
const decisionIntent=(snapshot:AssistantPresentationSnapshot,approval:Approval)=>snapshot.workspace.outbox?.find(item=>{const p=item.envelope.payload;return p.kind==='decide_approval'&&p.conversationId===approval.conversationId&&p.runId===approval.runId&&p.permissionRequestId===approval.permissionRequestId;});

const BUTTONS:Record<ApprovalChoice,string>={allow_once:'[data-approval-allow]',allow_session:'[data-approval-session]',allow_always:'[data-approval-always]',deny_once:'[data-approval-deny]'};

/** The choice a saved but unconfirmed decision made. The overlay imports only core types. */
const SAVED:Partial<Record<Approval['status'],ApprovalChoice>>={allowed_once:'allow_once',allowed_session:'allow_session',allowed_always:'allow_always',denied_once:'deny_once'};
const savedChoice=(status?:Approval['status'])=>status?SAVED[status]:undefined;

/** Review unresolved permissions on running goals, including saved decisions awaiting confirmation. */
export function activeAvatarApprovals(snapshot:AssistantPresentationSnapshot):Approval[]{
  const id=snapshot.workspace.activeConversationId??snapshot.activity.conversationId;
  if(!id||!snapshot.workspace.projections?.[id])return [];
  return Object.entries(snapshot.workspace.projections??{}).flatMap(([conversationId,projection])=>
    (projection.approvals??[]).filter(a=>a.conversationId===conversationId&&(a.status==='pending'||savedChoice(a.status))
      && projection.runs?.some(run=>run.runId===a.runId&&run.state==='running')));
}

/** Local review UI. Canonical store/controller owns decisions, signing, delivery and application. */
export function mountAvatarApproval(root:HTMLElement,presentation:AssistantPresentation,options:{geometry:()=>{hit:Rect;head?:Rect}|undefined;canDecide:boolean;navigation:Navigation;renderApproval?:RenderAvatarApproval}){
  const doc=root.ownerDocument,view=doc.defaultView!;const abort=new AbortController();const events={signal:abort.signal};
  const review=doc.createElement('button');review.type='button';review.className='avatar-approval-review';review.dataset.approvalReview='';review.dataset.overlayRegion='';review.hidden=true;review.setAttribute('aria-haspopup','dialog');review.setAttribute('aria-expanded','false');
  const panel=doc.createElement('section');panel.className='avatar-approval';panel.dataset.approvalPanel='';panel.dataset.overlayRegion='';panel.hidden=true;panel.setAttribute('role','dialog');panel.setAttribute('aria-label','Review Assistant request');
  panel.innerHTML='<header><strong>Permission request</strong><button type="button" data-approval-dismiss aria-label="Dismiss request review">×</button></header><div class="approval-details"><h3 data-approval-title></h3><p data-approval-description></p><pre data-approval-command></pre></div><p data-approval-feedback role="status" aria-live="polite"></p><div class="approval-actions"><button type="button" data-approval-deny>Deny once</button><button type="button" data-approval-allow>Allow once</button><button type="button" data-approval-session>Allow for session</button><button type="button" data-approval-always>Always allow</button><button type="button" data-approval-settings>Approval settings</button></div><button type="button" data-approval-retry data-approval-retry-fallback hidden>Retry delivery</button><button type="button" data-approval-full>Open full Assistant</button>';
  root.append(review,panel);
  const element=<T extends HTMLElement>(selector:string)=>panel.querySelector<T>(selector)!;
  const cardHost=doc.createElement('div');cardHost.dataset.avatarApprovalCard='';
  element('[data-approval-feedback]').before(cardHost);
  const card=options.renderApproval?.(cardHost);
  if(card){panel.dataset.sharedCard='';element('.approval-details').hidden=true;element('.approval-actions').hidden=true;}else cardHost.hidden=true;
  const states=new Map<string,{phase:'sending'|'submitted'|'error';error?:string}>();
  let alive=true,current:Approval|undefined,opened=false,viewport:Rect|undefined,priorFocus:HTMLElement|null=null,pointerRevision:number|undefined;
  function scene(){const r=root.getBoundingClientRect();const x=Math.max(0,r.left,viewport?.x??0),y=Math.max(0,r.top,viewport?.y??0);const right=Math.min(view.innerWidth,r.right,viewport?viewport.x+viewport.width:view.innerWidth),bottom=Math.min(view.innerHeight,r.bottom,viewport?viewport.y+viewport.height:view.innerHeight);return {x,y,width:Math.max(0,right-x),height:Math.max(0,bottom-y)};}
  function layout(){
    if(!alive||review.hidden)return;const scale=avatarUiScale(root),bounds=unscaleRect(scene(),scale),model=options.geometry();
    const head=model?.head?unscaleRect(model.head,scale):undefined;
    const hit=model?unscaleRect(model.head??model.hit,scale):{x:bounds.x+bounds.width/2,y:bounds.y+100,width:0,height:0};
    const badge=headPanelLayout({x:hit.x+hit.width+48/scale,y:hit.y},bounds,{width:156,height:40},head,48/scale);
    if(badge)Object.assign(review.style,{left:badge.x+'px',top:badge.y+'px',width:badge.width+'px',maxHeight:badge.height+'px'});
    if(opened){const box=headPanelLayout({x:hit.x+hit.width+48/scale,y:hit.y+52},bounds,{width:352,height:Math.max(240,panel.scrollHeight)},head,48/scale);if(box)Object.assign(panel.style,{left:box.x+'px',top:box.y+'px',width:box.width+'px',maxHeight:box.height+'px'});else close();}
  }
  function close(){opened=false;panel.hidden=true;review.setAttribute('aria-expanded','false');if(panel.contains(doc.activeElement)&&priorFocus?.isConnected)priorFocus.focus({preventScroll:true});}
  function refresh(){
    if(!alive)return;const snapshot=presentation.getSnapshot(),requests=activeAvatarApprovals(snapshot),next=requests[0];
    const activeKeys=new Set(requests.map(identity));for(const key of states.keys())if(!activeKeys.has(key))states.delete(key);
    const changed=(current?identity(current):null)!==(next?identity(next):null);
    current=next;if(changed)close();review.hidden=!next;review.textContent=requests.length>1?`Review requests (${requests.length})`:'Review request';
    if(!next){close();return;}
    const key=identity(next),local=states.get(key);const record=decisionIntent(snapshot,next);
    const saved=next.status!=='pending';
    const busy=saved||!!record||local?.phase==='sending'||local?.phase==='submitted';
    element('[data-approval-title]').textContent=next.title;element('[data-approval-description]').textContent=next.description;
    element('[data-approval-command]').textContent=next.command??'';element('[data-approval-command]').hidden=!next.command;
    const session=element<HTMLButtonElement>('[data-approval-session]');session.hidden=!next.allowSession;session.disabled=!options.canDecide||busy;
    const always=element<HTMLButtonElement>('[data-approval-always]');always.hidden=!next.allowAlways;always.disabled=!options.canDecide||busy;
    element('[data-approval-settings]').hidden=!options.navigation.openPermissions;
    element<HTMLButtonElement>('[data-approval-allow]').disabled=!options.canDecide||busy;element<HTMLButtonElement>('[data-approval-deny]').disabled=!options.canDecide||busy;
    const feedback=record?.state==='failed'?'The saved decision has not been confirmed. Decision delivery needs attention.':local?.phase==='error'?(saved?'The saved decision has not been confirmed.':local.error??'Decision could not be submitted.'):saved?'Decision saved. Waiting for confirmation.':!options.canDecide?'No agent connected. This request is read-only.':local?.phase==='sending'?'Submitting your decision…':busy?'Decision submitted; waiting for confirmation.':'';
    element('[data-approval-feedback]').textContent=feedback;panel.setAttribute('aria-busy',String(busy));element('[data-approval-full]').hidden=!options.navigation.openApproval;
    const retryAvailable=saved&&!record&&options.canDecide;
    const retrying=local?.phase==='sending'||local?.phase==='submitted';
    const retryButton=element<HTMLButtonElement>('[data-approval-retry-fallback]');retryButton.hidden=!!card||!retryAvailable;retryButton.disabled=retrying;
    card?.update({title:next.title,detail:next.description,command:next.command,
      onAllowSession:next.allowSession?()=>void decide('allow_session'):undefined,
      onAllowAlways:next.allowAlways?()=>void decide('allow_always'):undefined,
      onApprovalSettings:options.navigation.openPermissions?()=>{close();options.navigation.openPermissions?.();}:undefined,busy:!options.canDecide||busy,onAllow:()=>void decide('allow_once'),onDeny:()=>void decide('deny_once'),
      onRetry:retryAvailable?()=>void retry():undefined,retrying});
    layout();
  }
  function open(){refresh();if(!current)return;priorFocus=doc.activeElement instanceof view.HTMLElement?doc.activeElement as HTMLElement:null;opened=true;panel.hidden=false;review.setAttribute('aria-expanded','true');layout();element<HTMLButtonElement>('[data-approval-dismiss]').focus({preventScroll:true});}
  async function retry(){
    const saved=savedChoice(current?.status);
    if(saved)await decide(saved,true);
  }
  async function decide(decision:ApprovalChoice,retrySaved=false){
    if(!alive||!opened||!current||!options.canDecide)return;
    const key=identity(current),snapshot=presentation.getSnapshot(),fresh=activeAvatarApprovals(snapshot).find(a=>identity(a)===key);
    if(!fresh){refresh();return;}
    if((retrySaved?savedChoice(fresh.status)!==decision:fresh.status!=='pending')||decisionIntent(snapshot,fresh)||['sending','submitted'].includes(states.get(key)?.phase??'')){refresh();return;}
    const button=element<HTMLButtonElement>(retrySaved?'[data-approval-retry-fallback]':BUTTONS[decision]);if(button.disabled)return;
    states.set(key,{phase:'sending'});refresh();
    try{await presentation.dispatch({kind:'decide_approval',permissionRequestId:fresh.permissionRequestId,decision});if(alive)states.set(key,{phase:'submitted'});}
    catch{if(alive)states.set(key,{phase:'error',error:'The permission decision has not been confirmed.'});}
    // A completion never opens a dismissed review, changes request selection, or marks canonical status applied.
    if(alive)refresh();
  }
  review.addEventListener('click',open,events);element('[data-approval-dismiss]').addEventListener('click',close,events);
  element('[data-approval-allow]').addEventListener('click',()=>void decide('allow_once'),events);element('[data-approval-deny]').addEventListener('click',()=>void decide('deny_once'),events);
  element('[data-approval-retry-fallback]').addEventListener('click',()=>void retry(),events);
  element('[data-approval-full]').addEventListener('click',()=>{close();options.navigation.openApproval?.();},events);
  element('[data-approval-session]').addEventListener('click',()=>void decide('allow_session'),events);
  element('[data-approval-always]').addEventListener('click',()=>void decide('allow_always'),events);
  element('[data-approval-settings]').addEventListener('click',()=>{close();options.navigation.openPermissions?.();},events);
  panel.addEventListener('keydown',event=>{if(event.key==='Escape'){event.preventDefault();close();}},events);
  view.addEventListener('pointerdown',event=>{if(opened&&!panel.contains(event.target as Node)&&!review.contains(event.target as Node))close();},{...events,capture:true});view.addEventListener('resize',layout,events);
  refresh();return {update:refresh,layout,viewport(value:Rect){viewport=value;layout();},pointerClick(value:{revision:number;x:number;y:number}){if(pointerRevision===undefined){pointerRevision=value.revision;return;}if(value.revision===pointerRevision)return;pointerRevision=value.revision;const rect=panel.getBoundingClientRect(),badge=review.getBoundingClientRect();const inside=(r:DOMRect)=>value.x>=r.left&&value.x<=r.right&&value.y>=r.top&&value.y<=r.bottom;if(opened&&!inside(rect)&&!inside(badge))close();},dispose(){alive=false;abort.abort();close();states.clear();card?.dispose();review.remove();panel.remove();}};
}
