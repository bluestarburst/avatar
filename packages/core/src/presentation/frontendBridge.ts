import type { AssistantPresentation, AssistantPresentationCommand, AssistantPresentationSnapshot } from '../presentation.js';

export const PRESENTATION_FRONTEND_EVENT = 'assistant:presentation:frontend:v1';
export interface PresentationFrontendPort {
  listen(receive: (message: unknown) => void): Promise<() => void>;
  send(message: unknown): Promise<void>;
}
type PersonaCommand = Extract<AssistantPresentationCommand, {kind:'submit_prompt'|'cancel_run'|'decide_approval'|'call_control'}>;
type Request = {version:1;kind:'attach';client:string}|{version:1;kind:'detach';client:string;generation:string}|{version:1;kind:'command';client:string;generation:string;id:string;sequence:number;command:PersonaCommand}|{version:1;kind:'navigate';client:string;generation:string;target:'chat'|'approval'|'permissions'};
type Response = {version:1;kind:'ready'|'closed';generation:string}|{version:1;kind:'snapshot';generation:string;client:string;sequence:number;snapshot:AssistantPresentationSnapshot}|{version:1;kind:'result';generation:string;client:string;id:string;ok:boolean;code?:string};
const record=(value:unknown):value is Record<string,unknown> => Boolean(value)&&typeof value==='object'&&!Array.isArray(value);
const id=(value:unknown):value is string => typeof value==='string'&&value.length>0&&value.length<=200&&!/[\x00-\x1f]/.test(value);
function request(value:unknown):Request|null {
  if(!record(value)||value.version!==1||!id(value.client))return null;
  if(value.kind==='attach')return {version:1,kind:'attach',client:value.client};
  if(!id(value.generation))return null;
  if(value.kind==='detach')return {version:1,kind:'detach',client:value.client,generation:value.generation};
  if(value.kind==='navigate'&&(value.target==='chat'||value.target==='approval'||value.target==='permissions'))return {version:1,kind:'navigate',client:value.client,generation:value.generation,target:value.target};
  if(value.kind!=='command'||!id(value.id)||!Number.isSafeInteger(value.sequence)||Number(value.sequence)<1||!record(value.command))return null;
  const command=value.command;let parsed:PersonaCommand;
  if(command.kind==='submit_prompt'&&typeof command.text==='string'&&command.text.trim().length>0&&command.text.length<=16000&&Object.keys(command).every(key=>['kind','text'].includes(key)))parsed={kind:'submit_prompt',text:command.text};
  else if(command.kind==='cancel_run'&&id(command.conversationId)&&id(command.runId)&&Object.keys(command).every(key=>['kind','conversationId','runId'].includes(key)))parsed={kind:'cancel_run',conversationId:command.conversationId,runId:command.runId};
  else if(command.kind==='decide_approval'&&id(command.permissionRequestId)&&(command.decision==='allow_once'||command.decision==='allow_session'||command.decision==='allow_always'||command.decision==='deny_once')&&Object.keys(command).every(key=>['kind','permissionRequestId','decision'].includes(key)))parsed={kind:'decide_approval',permissionRequestId:command.permissionRequestId,decision:command.decision};
  else if(command.kind==='call_control'&&command.action==='start'&&Object.keys(command).every(key=>['kind','action'].includes(key)))parsed={kind:'call_control',action:'start'};
  else if(command.kind==='call_control'&&command.action==='end'&&id(command.sessionId)&&Object.keys(command).every(key=>['kind','action','sessionId'].includes(key)))parsed={kind:'call_control',action:'end',sessionId:command.sessionId};
  else if(command.kind==='call_control'&&(command.action==='mute'||command.action==='audio')&&id(command.sessionId)&&typeof command.enabled==='boolean'&&Object.keys(command).every(key=>['kind','action','sessionId','enabled'].includes(key)))parsed={kind:'call_control',action:command.action,sessionId:command.sessionId,enabled:command.enabled};
  else return null;
  return {version:1,kind:'command',client:value.client,generation:value.generation,id:value.id,sequence:Number(value.sequence),command:parsed};
}
const emptySnapshot=():AssistantPresentationSnapshot=>({contractVersion:1,workspace:{conversations:[],projections:{},drafts:{},outbox:[],errors:[]},activity:{phase:'idle',conversationId:null,runId:null},capabilities:{cancelRun:false},promptReadiness:{state:'unknown'}});

/** Local frontend relay only. The supplied persona facade remains the execution authority. */
export async function hostPersonaPresentation(port:PresentationFrontendPort, source:AssistantPresentation, options:{generation:string;navigate:(target:'chat'|'approval'|'permissions')=>void;maxClients?:number}) {
  if(!id(options.generation))throw new Error('Invalid frontend view generation');
  let alive=true;let revision=0;
  const clients=new Map<string,{sequence:number;receipts:Map<string,{signature:string;result:Promise<Response>}>}>();
  const send=(message:Response)=>port.send(message).catch(()=>undefined);
  const publish=(client:string)=>{try{return send({version:1,kind:'snapshot',generation:options.generation,client,sequence:++revision,snapshot:source.getSnapshot()});}catch{return send({version:1,kind:'closed',generation:options.generation});}};
  const stop=await port.listen(value=>{
    if(!alive)return;const message=request(value);if(!message)return;
    if(message.kind==='attach') {
      if(!clients.has(message.client)) {if(clients.size>=(options.maxClients??2))return;clients.set(message.client,{sequence:0,receipts:new Map()});}
      void publish(message.client);return;
    }
    if(message.generation!==options.generation)return;
    if(message.kind==='detach'){clients.delete(message.client);return;}
    const client=clients.get(message.client);if(!client)return;
    if(message.kind==='navigate'){options.navigate(message.target);return;}
    if(message.kind!=='command')return;
    const signature=JSON.stringify({sequence:message.sequence,command:message.command});const existing=client.receipts.get(message.id);
    if(existing) {
      if(existing.signature!==signature){void send({version:1,kind:'result',generation:options.generation,client:message.client,id:message.id,ok:false,code:'command_conflict'});return;}
      void existing.result.then(send);return;
    }
    if(message.sequence!==client.sequence+1){void send({version:1,kind:'result',generation:options.generation,client:message.client,id:message.id,ok:false,code:'out_of_order'});return;}
    client.sequence=message.sequence;
    const result:Promise<Response>=Promise.resolve().then(()=>{if(!alive||clients.get(message.client)!==client)throw new Error('Persona owner retired');return source.dispatch(message.command);}).then(()=>({version:1 as const,kind:'result' as const,generation:options.generation,client:message.client,id:message.id,ok:true}),()=>({version:1 as const,kind:'result' as const,generation:options.generation,client:message.client,id:message.id,ok:false,code:'command_failed'}));
    client.receipts.set(message.id,{signature,result});
    // Older sequence numbers remain rejected after their receipt is evicted; no retry owner.
    if(client.receipts.size>256)client.receipts.delete(client.receipts.keys().next().value!);
    void result.then(response=>{if(alive&&clients.get(message.client)===client)void send(response);});
  });
  const stopSource=source.subscribe(()=>{for(const client of clients.keys())void publish(client);});
  await send({version:1,kind:'ready',generation:options.generation});
  return async()=>{if(!alive)return;alive=false;stop();stopSource();clients.clear();await send({version:1,kind:'closed',generation:options.generation});};
}

/** No auth, controller, harness, policy, persisted credentials, or delivery retry lives here. */
export async function connectPersonaPresentation(port:PresentationFrontendPort, options:{client:string;createCommandId:()=>string}) {
  if(!id(options.client))throw new Error('Invalid frontend client instance');
  let alive=true;let generation:string|undefined;let revision=-1;let commandSequence=0;let snapshot=emptySnapshot();
  const closedGenerations=new Set<string>();const listeners=new Set<()=>void>();const pending=new Map<string,{resolve:()=>void;reject:(error:Error)=>void}>();
  const notify=()=>{for(const listener of listeners)listener();};
  const invalidate=()=>{snapshot=emptySnapshot();revision=-1;for(const item of pending.values())item.reject(new Error('Persona owner is unavailable'));pending.clear();notify();};
  const attach=()=>port.send({version:1,kind:'attach',client:options.client});
  const stop=await port.listen(value=>{
    if(!alive||!record(value)||value.version!==1||!id(value.generation))return;
    if(value.kind==='ready') {if(closedGenerations.has(value.generation))return;if(generation!==value.generation){invalidate();generation=value.generation;commandSequence=0;}void attach().catch(()=>invalidate());return;}
    if(value.kind==='closed'){closedGenerations.add(value.generation);if(generation===value.generation){generation=undefined;invalidate();}return;}
    if(value.client!==options.client||closedGenerations.has(value.generation))return;
    if(value.kind==='snapshot'&&record(value.snapshot)&&value.snapshot.contractVersion===1&&record(value.snapshot.workspace)&&record(value.snapshot.activity)&&record(value.snapshot.capabilities)&&Number.isSafeInteger(value.sequence)) {
      if(generation&&generation!==value.generation)return;if(Number(value.sequence)<=revision)return;
      generation=value.generation;revision=Number(value.sequence);snapshot=value.snapshot as unknown as AssistantPresentationSnapshot;notify();return;
    }
    if(value.kind==='result'&&generation===value.generation&&id(value.id)&&typeof value.ok==='boolean') {const item=pending.get(value.id);if(!item)return;pending.delete(value.id);if(value.ok)item.resolve();else item.reject(new Error(typeof value.code==='string'?value.code:'Persona command failed'));}
  });
  const presentation:AssistantPresentation={getSnapshot:()=>snapshot,subscribe(listener){listeners.add(listener);return()=>{listeners.delete(listener);};},async dispatch(command){
    if(!alive||!generation)throw new Error('Persona owner is unavailable');
    if(command.kind!=='submit_prompt'&&command.kind!=='cancel_run'&&command.kind!=='decide_approval'&&command.kind!=='call_control')throw new Error('Avatar commands are limited to persona input, call controls, cancellation and approval decisions');
    if(command.kind==='submit_prompt'&&command.conversationId&&command.conversationId!==snapshot.activity.conversationId)throw new Error('Avatar input cannot select a worker conversation');
    const commandId=options.createCommandId();if(!id(commandId)||pending.has(commandId))throw new Error('Invalid frontend command ID');
    const normalized=command.kind==='submit_prompt'?{kind:'submit_prompt' as const,text:command.text}:command;
    const message={version:1,kind:'command',client:options.client,generation,id:commandId,sequence:commandSequence+1,command:normalized};if(!request(message))throw new Error('Invalid persona command');commandSequence++;
    return new Promise<void>((resolve,reject)=>{pending.set(commandId,{resolve,reject});void port.send(message).catch(()=>{pending.delete(commandId);reject(new Error('Persona command could not be delivered'));});});
  }};
  await attach();
  return {presentation,navigate(target:'chat'|'approval'|'permissions'){if(alive&&generation)void port.send({version:1,kind:'navigate',client:options.client,generation,target});},async close(){if(!alive)return;alive=false;stop();invalidate();listeners.clear();await port.send({version:1,kind:'detach',client:options.client,generation}).catch(()=>undefined);}};
}
