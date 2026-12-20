import {hostPersonaPresentation,connectPersonaPresentation,type PresentationFrontendPort} from '@assistant/core/presentation';
import {describe,it,expect,vi} from "vitest";
import type {HarnessAdapter,HarnessEvent} from "@assistant/adapters";
import {InMemoryExecutorStore} from "@assistant/core/conversation";
import {ConversationHostService} from "../src/conversationHostService.js";
import {DesktopConversationWorkspaceController} from "../src/desktopConversationWorkspaceController.js";
import {createDesktopPersonaPresentation,createPresentationPromptReadinessSource} from "../src/assistantPresentation.js";

import { chatRow, hostService, turnLog, admittedTurn, history as readThread } from "./support/turnLog.js";
async function fixture(){
 const harness:HarnessAdapter={
  metadata:{id:"hermes-persona-fixture",name:"Hermes fixture",hosting:"desktop",capabilities:{sessions:true,sessionLoad:true,streaming:true,cancellation:true,permissions:true,toolBroker:true,crashRecovery:true}},
  doctor:async()=>({ready:true,installed:true,message:"fixture",missingSetup:[]}),diagnostics:async()=>({healthy:true,running:false,recoverable:true,details:{}}),
  async *install(){},start:vi.fn(async()=>{}),recover:async()=>{},configureToolBroker:async()=>{},listSessions:async()=>[],
  createSession:vi.fn(async()=>"persona-session"),loadSession:async sessionId=>({sessionId}),
  prompt:vi.fn(async function*(sessionId,input):AsyncIterable<HarnessEvent>{yield{kind:"complete",sessionId,requestId:input.requestId,text:`fixture:${input.text}`};}),
  cancel:vi.fn(async()=>{}),respondToPermission:vi.fn(async()=>{}),stop:vi.fn(async()=>{})
 };
 const repository=new InMemoryExecutorStore();let controller:DesktopConversationWorkspaceController|undefined;
 const service=hostService({repository,harness,hostDeviceId:"desktop",onCommitted:async()=>{await controller?.refresh();}});
 await service.initialize();controller=new DesktopConversationWorkspaceController({hostDeviceId:"desktop",readLog:turnLog(service).readLog,service});await controller.initialize();
 const worker=await chatRow(controller,service,"Worker selected in harness");
 return{harness,repository,service,controller,worker:worker.conversationId};
}
async function queuedPersona(f:Awaited<ReturnType<typeof fixture>>,id:string){
 await admittedTurn(turnLog(f.service),f.repository,{commandId:"queued",subjectDigest:"a".repeat(64),conversationId:id,senderDeviceId:"desktop",userMessageId:"queued-user",assistantMessageId:"queued-answer",runId:"queued-run",text:"Existing canonical turn",harnessKind:"hermes",createdAtMs:Date.now()});
 await f.controller.refresh();
}
describe("canonical persona facade",()=>{
 it("grounds explicit task overviews without replaying invented model timing or altering prior history",async()=>{
  const f=await fixture();try{
   vi.mocked(f.harness.prompt).mockImplementation(async function*(sessionId,input){yield{kind:"complete",sessionId,requestId:input.requestId,text:"All tasks finished a minute ago. New conversation wrapped up earlier today."};});
   const facade=await createDesktopPersonaPresentation(f.controller);const id=facade.getSnapshot().workspace.activeConversationId!;
   await facade.dispatch({kind:"submit_prompt",text:"Keep me posted."});await f.service.waitForIdle();
   const old=(readThread(f.service, id)).messages.at(-1)!;
   await facade.dispatch({kind:"submit_prompt",text:"Give me a friendly overview of the tasks. Do not call any tools or start tasks."});await f.service.waitForIdle();await f.controller.refresh();
   const history=readThread(f.service, id);const last=history.messages.at(-1)!;
   expect(last.status).toBe("final");expect(last.text).toBe("I don’t see work underway in the recent chats I can check. This doesn’t cover every background task.");
   expect(last.text).not.toMatch(/minute|today|wrapped up|finished/);expect(history.messages.find(row=>row.messageId===old.messageId)?.text).toBe(old.text);
   expect(f.harness.prompt).toHaveBeenCalledTimes(1);expect(facade.getSnapshot().spokenMessages?.at(-1)?.text).toBe(last.text);
   expect(f.controller.getSnapshot().activeConversationId).toBe(f.worker);
  }finally{await f.service.dispose();}
 });
 it("keeps real failed worker status and reports unavailable snapshots instead of pretending success",async()=>{
  const f=await fixture();try{
   vi.mocked(f.harness.prompt).mockImplementation(async function*(){throw new Error("PRIVATE raw provider error");});
   await f.controller.sendPrompt("Worker request",f.worker);await f.service.waitForIdle();
   const facade=await createDesktopPersonaPresentation(f.controller);const id=facade.getSnapshot().workspace.activeConversationId!;
   await facade.dispatch({kind:"submit_prompt",text:"Give me a status update on my work"});await f.service.waitForIdle();
   const failed=(readThread(f.service, id)).messages.at(-1)!;
   expect(failed.text).toContain("ran into a problem");expect(failed.text).not.toMatch(/PRIVATE|success|today|finished/);expect(f.harness.prompt).toHaveBeenCalledTimes(1);
   vi.spyOn(turnLog(f.service).execution,"readLog").mockRejectedValueOnce(new Error("PRIVATE storage failure"));
   await facade.dispatch({kind:"submit_prompt",text:"Give me a status update on my work"});await f.service.waitForIdle();
   const unavailable=(readThread(f.service, id)).messages.at(-1)!;
   expect(unavailable.text).toBe("I can’t read the recent work statuses, so I can’t give you a reliable update.");expect(f.harness.prompt).toHaveBeenCalledTimes(1);
  }finally{await f.service.dispose();}
 });

 it("speaks delivered Teto summaries while retaining internal reports only in canonical history",async()=>{
  const f=await fixture();try{
   const facade=await createDesktopPersonaPresentation(f.controller);const id=facade.getSnapshot().workspace.activeConversationId!;
   await facade.dispatch({kind:"submit_prompt",text:"Initialize the existing persona session"});await f.service.waitForIdle();
   const messageId=`hermes-completion:${"a".repeat(64)}`;
   const raw="[ASYNC DELEGATION BATCH COMPLETE — internal-delivery]\nA delegate_task unit returned.\nTASK: failed\nTool trace: terminal {\"command\":\"private arguments\"}";
   await turnLog(f.service).execution.recordCompletion!(id,messageId,raw,[]);
   await f.controller.refresh();const snapshot=facade.getSnapshot();
   expect(snapshot.workspace.projections[id]?.messages.find(row=>row.messageId===messageId)?.text).toBe(raw);
   const spoken=snapshot.spokenMessages?.find(row=>row.id===messageId);
   expect.soft(spoken).toBeUndefined();
   const summaryId=`hermes-completion:${"b".repeat(64)}`;
   const summary="I checked the file: it contains 64 bytes and matches the expected digest. Want me to explain what changed?";
   await turnLog(f.service).execution.recordCompletion!(id,summaryId,summary,[]);
   await f.controller.refresh();
   expect(facade.getSnapshot().spokenMessages?.find(row=>row.id===summaryId)?.text).toBe(summary);
   expect((readThread(f.service, id)).messages.find(row=>row.messageId===summaryId)?.text).toBe(summary);
  }finally{await f.service.dispose();}
 });
 it("shares one authoritative singleton across concurrent facades while the harness keeps its worker selection",async()=>{
  const f=await fixture();try{
   const [a,b]=await Promise.all([createDesktopPersonaPresentation(f.controller),createDesktopPersonaPresentation(f.controller)]);
   const id=a.getSnapshot().workspace.activeConversationId!;expect(b.getSnapshot().workspace.activeConversationId).toBe(id);
   expect(a.getSnapshot().workspace.conversations).toHaveLength(1);expect(a.getSnapshot().workspace.conversations[0]?.assistant?.logicalAssistantId).toBe("assistant:desktop");
   expect(f.controller.getSnapshot().activeConversationId).toBe(f.worker);expect(f.controller.getSnapshot().conversations.filter(row=>row.conversationMode==="assistant")).toHaveLength(1);
   expect(f.harness.createSession).not.toHaveBeenCalled();expect(f.harness.prompt).not.toHaveBeenCalled();expect(a.getSnapshot().promptReadiness).toEqual({state:"unknown"});
  }finally{await f.service.dispose();}
 });
 it("routes default submit only to the persona and rejects a requested worker instead of silently rerouting",async()=>{
  const f=await fixture();try{
   const facade=await createDesktopPersonaPresentation(f.controller);const persona=facade.getSnapshot().workspace.activeConversationId!;
   await expect(facade.dispatch({kind:"submit_prompt",text:"Wrong target",conversationId:f.worker})).rejects.toThrow("canonical Assistant");expect(f.harness.prompt).not.toHaveBeenCalled();
   await facade.dispatch({kind:"submit_prompt",text:"Persona prompt"});await f.service.waitForIdle();await f.controller.refresh();
   expect(f.controller.getSnapshot().activeConversationId).toBe(f.worker);expect(facade.getSnapshot().workspace.activeConversationId).toBe(persona);
   expect((readThread(f.service, persona)).messages.some(row=>row.text==="Persona prompt")).toBe(true);
   expect((readThread(f.service, f.worker)).messages).toHaveLength(0);
   expect(f.harness.createSession).toHaveBeenCalledExactlyOnceWith({cwd:undefined,metadata:{assistantConversationId:persona,logicalAssistantId:"assistant:desktop"}});
  }finally{await f.service.dispose();}
 });
 it("gives the canonical persona a bounded worker digest without rewriting user history",async()=>{
  const f=await fixture();try{
   const facade=await createDesktopPersonaPresentation(f.controller);const id=facade.getSnapshot().workspace.activeConversationId!;
   await facade.dispatch({kind:"submit_prompt",text:"What are we working on?"});await f.service.waitForIdle();await f.controller.refresh();
   const call=vi.mocked(f.harness.prompt).mock.calls[0]!;
   expect(call[1].text).toBe("What are we working on?");
   expect(call[1].assistantContext?.tasks).toEqual([]);
   expect((readThread(f.service, id)).messages[0]?.text).toBe("What are we working on?");
   await f.controller.sendPrompt("Worker request",f.worker);await f.service.waitForIdle();
   expect(vi.mocked(f.harness.prompt).mock.calls.at(-1)?.[1].assistantContext).toBeUndefined();
  }finally{await f.service.dispose();}
 });
 it("keeps raw tool JSON canonical while giving the avatar a separate honest spoken view",async()=>{
  const f=await fixture();try{
   vi.mocked(f.harness.prompt).mockImplementation(async function*(sessionId,input){yield{kind:"complete",sessionId,requestId:input.requestId,text:'{"name":"memory","arguments":{"action":"add"}}'};});
   const facade=await createDesktopPersonaPresentation(f.controller);const id=facade.getSnapshot().workspace.activeConversationId!;
   await facade.dispatch({kind:"submit_prompt",text:"Keep me posted."});await f.service.waitForIdle();await f.controller.refresh();
   const snapshot=facade.getSnapshot();expect(snapshot.spokenMessages?.at(-1)?.text).toBe("I don’t have a clear answer yet.");
   expect(snapshot.workspace.projections[id]?.messages.at(-1)?.text).toContain('"arguments"');
   expect((readThread(f.service, id)).messages.at(-1)?.text).toContain('"arguments"');
  }finally{await f.service.dispose();}
 });
 it("preserves default open selection while non-selecting ensure leaves the harness unchanged",async()=>{
  const f=await fixture();try{const ensured=await f.controller.ensureAssistantConversation({select:false});expect(f.controller.getSnapshot().activeConversationId).toBe(f.worker);const opened=await f.controller.openAssistantConversation();expect(opened.conversationId).toBe(ensured.conversationId);expect(f.controller.getSnapshot().activeConversationId).toBe(ensured.conversationId);}finally{await f.service.dispose();}
 });
 it("cancels only an active persona run",async()=>{
  const f=await fixture();try{
   const facade=await createDesktopPersonaPresentation(f.controller);const id=facade.getSnapshot().workspace.activeConversationId!;await queuedPersona(f,id);
  
   const cancel=vi.spyOn(f.controller,"cancelRun");await expect(facade.dispatch({kind:"cancel_run",conversationId:f.worker,runId:"queued-run"})).rejects.toThrow("canonical Assistant");await expect(facade.dispatch({kind:"cancel_run",conversationId:id,runId:"foreign-run"})).rejects.toThrow("no longer active");expect(cancel).not.toHaveBeenCalled();
   await facade.dispatch({kind:"cancel_run",conversationId:id,runId:"queued-run"});expect(cancel).toHaveBeenCalledExactlyOnceWith(id,"queued-run");expect(f.controller.getSnapshot().activeConversationId).toBe(f.worker);
   await expect(facade.dispatch({kind:"cancel_run",conversationId:id,runId:"queued-run"})).rejects.toThrow("no longer active");
  }finally{await f.service.dispose();}
 });
 it("allows Stop for an original native unknown outcome without replay or changing the selected worker",async()=>{
  const f=await fixture();try{
   const facade=await createDesktopPersonaPresentation(f.controller);const id=facade.getSnapshot().workspace.activeConversationId!;
   await queuedPersona(f,id);
   await f.repository.startRun({conversationId:id,runId:"queued-run",adapterId:f.harness.metadata.id,harnessSessionId:"companion:original-session",startedAtMs:3000});
   const{run}=await f.repository.finishRun({conversationId:id,runId:"queued-run",state:"interrupted",errorCode:"native_human_outcome",completedAtMs:4000});
   await turnLog(f.service).execution.recordSettled!({run,reply:{messageId:run.assistantMessageId,status:"error",text:"",parts:[],finishReason:"error"}},"epoch");
   await f.controller.refresh();
   const cancel=vi.spyOn(f.harness,"cancel").mockResolvedValue({nativeHumanOutcome:true});
   expect(facade.getSnapshot().activity.phase).toBe("error");
   await facade.dispatch({kind:"cancel_run",conversationId:id,runId:"queued-run"});
   expect(cancel).toHaveBeenCalledExactlyOnceWith("queued-run",{conversationId:id,sessionId:"companion:original-session"});
   expect((readThread(f.service, id)).messages.at(-1)).toMatchObject({status:"cancelled",text:""});
   expect(f.harness.prompt).not.toHaveBeenCalled();expect(f.controller.getSnapshot().activeConversationId).toBe(f.worker);
   await expect(facade.dispatch({kind:"cancel_run",conversationId:id,runId:"queued-run"})).rejects.toThrow("no longer active");
  }finally{await f.service.dispose();}
 });
 it("rejects selection and unknown permissions while forwarding optional existing readiness notifications",async()=>{
  const f=await fixture();try{
   const readiness=createPresentationPromptReadinessSource();const facade=await createDesktopPersonaPresentation(f.controller,{readiness});const listener=vi.fn();const stop=facade.subscribe(listener);readiness.update({state:"ready"});expect(listener).toHaveBeenCalledOnce();expect(facade.getSnapshot().promptReadiness?.state).toBe("ready");
   const select=vi.spyOn(f.controller,"selectConversation"),decide=vi.spyOn(f.controller,"decideApproval");await expect(facade.dispatch({kind:"select_conversation",conversationId:f.worker})).rejects.toThrow("harness interface");await expect(facade.dispatch({kind:"decide_approval",permissionRequestId:"permission",decision:"allow_once"})).rejects.toThrow("no longer pending");expect(select).not.toHaveBeenCalled();expect(decide).not.toHaveBeenCalled();expect(f.harness.respondToPermission).not.toHaveBeenCalled();stop();
  }finally{await f.service.dispose();}
 });
 it.each(["allow_once", "deny_once"] as const)("relays a saved %s worker decision to the canonical owner without exposing its transcript",async(decision)=>{
  const f=await fixture();let finish!:()=>void;const waiting=new Promise<void>(resolve=>{finish=resolve;});
  let rejectDecision!:(error:Error)=>void;const nativeDecision=new Promise<void>((_,reject)=>{rejectDecision=reject;});
  let closeView:(()=>Promise<void>)|undefined,closeOwner:(()=>Promise<void>)|undefined;
  try{
   vi.mocked(f.harness.prompt).mockImplementation(async function*(sessionId,input){
    yield{kind:"permission",sessionId,requestId:input.requestId,permissionRequestId:"worker-permission",payload:{toolCallId:"focus",title:"Computer control",description:"Focus the disposable fixture?"}};
    await waiting;yield{kind:"complete",sessionId,requestId:input.requestId,text:"Internal worker details"};
   });
   vi.mocked(f.harness.respondToPermission).mockImplementation(async()=>{await nativeDecision;finish();});
   const serviceDecision=vi.spyOn(f.service,"decideApproval");
   const facade=await createDesktopPersonaPresentation(f.controller);const persona=facade.getSnapshot().workspace.activeConversationId!;
   const listeners=new Set<(message:unknown)=>void>();const port:PresentationFrontendPort={async listen(fn){listeners.add(fn);return()=>{listeners.delete(fn);};},async send(message){for(const fn of [...listeners])fn(message);}};
   closeOwner=await hostPersonaPresentation(port,facade,{generation:"approval-owner",navigate:vi.fn()});
   const client=await connectPersonaPresentation(port,{client:"actual-avatar",createCommandId:()=>crypto.randomUUID()});closeView=client.close;
   await f.controller.sendPrompt("Private operational brief",f.worker);
   await vi.waitFor(()=>expect(f.controller.getSnapshot().projections[f.worker]?.approvals[0]?.status).toBe("pending"));
   const submission=client.presentation.dispatch({kind:"decide_approval",permissionRequestId:"worker-permission",decision});
   const rejected=submission.then(()=>null,error=>error as Error);
   const saved=decision==="allow_once"?"allowed_once":"denied_once";
   await vi.waitFor(()=>expect(f.controller.getSnapshot().projections[f.worker]?.approvals[0]?.status).toBe(saved));
   const view=client.presentation.getSnapshot();expect(view.workspace.conversations.map(row=>row.conversationId)).toEqual([persona]);
   expect.soft(view.workspace.projections[f.worker]?.approvals[0]?.status).toBe(saved);
   expect.soft(view.workspace.projections[f.worker]?.messages).toEqual([]);expect(view.spokenMessages).toEqual([]);
   rejectDecision(new Error("Native decision delivery unavailable"));expect((await rejected)?.message).toBe("command_failed");
   expect.soft(facade.getSnapshot().workspace.projections[f.worker]?.approvals[0]?.status).toBe(saved);
   await expect(client.presentation.dispatch({kind:"decide_approval",permissionRequestId:"worker-permission",decision:decision==="allow_once"?"deny_once":"allow_once"})).rejects.toThrow("command_failed");
   expect(f.harness.respondToPermission).toHaveBeenCalledExactlyOnceWith("worker-permission",{outcome:"selected",optionId:decision});
   // Recreate the local view/controller, then retry through the real facade.
   // The canonical receipt must supply the original decision, not a new intent.
   await closeView(); await closeOwner();
   const restarted = new DesktopConversationWorkspaceController({hostDeviceId:"desktop",readLog:turnLog(f.service).readLog,service:f.service});
   await restarted.initialize();
   const recoveredFacade = await createDesktopPersonaPresentation(restarted);
   closeOwner=await hostPersonaPresentation(port,recoveredFacade,{generation:"approval-recovered",navigate:vi.fn()});
   const recovered=await connectPersonaPresentation(port,{client:"recovered-avatar",createCommandId:()=>crypto.randomUUID()});closeView=recovered.close;
   vi.mocked(f.harness.respondToPermission).mockImplementation(async()=>{finish();});
   const [input,nativeChoice]=serviceDecision.mock.calls[0]!;
   await recovered.presentation.dispatch({kind:"decide_approval",permissionRequestId:"worker-permission",decision});
   await f.service.waitForIdle();
   expect(serviceDecision.mock.calls[1]).toEqual([input,nativeChoice]);
   expect(turnLog(f.service).approvalWrites.at(-1)?.status).toBe("applied");
   expect(facade.getSnapshot().workspace.projections[f.worker]).toBeUndefined();expect(f.controller.getSnapshot().activeConversationId).toBe(f.worker);
   expect(f.harness.respondToPermission).toHaveBeenCalledTimes(2);
  }finally{finish();await closeView?.();await closeOwner?.();await f.service.dispose();}
 });

});
