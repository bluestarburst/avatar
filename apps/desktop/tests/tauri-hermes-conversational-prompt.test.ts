// @vitest-environment happy-dom
import {beforeEach,afterEach,it,expect,vi} from "vitest";
const native=vi.hoisted(()=>({invoke:vi.fn(),listen:vi.fn(async()=>()=>{})}));
vi.mock("@tauri-apps/api/core",()=>({invoke:native.invoke}));
vi.mock("@tauri-apps/api/event",()=>({listen:native.listen}));
import {TauriHermesHarnessAdapter} from "../src/tauriBridge.js";
import {CompanionGatewayUnavailableError,HarnessOutcomeUnknownError} from "@assistant/adapters/browser";
beforeEach(()=>{Object.defineProperty(window,"__TAURI_INTERNALS__",{value:{},configurable:true});native.invoke.mockResolvedValue("Here’s where things stand.");});
afterEach(()=>{native.invoke.mockReset();Reflect.deleteProperty(window,"__TAURI_INTERNALS__");});
it("keeps user text unchanged and supplies character selection and task data separately",async()=>{
 const adapter=new TauriHermesHarnessAdapter(()=>"unchanged-model");
 for await(const _ of adapter.prompt("same-session",{text:"How is it going?",requestId:"same-run",assistantContext:{version:1,coverage:"recent_local_tasks",hasMore:false,tasks:[{title:"Trip planning",state:"running"}]}},new AbortController().signal)){}
 const [command,body]=native.invoke.mock.calls[0]!;expect(command).toBe("assistant_desktop_harness_prompt");
 expect(body.sessionId).toBe("same-session");expect(body.requestId).toBe("same-run");expect(body.conversationPersona).toBe("avatar-companion-v1");expect(body.input).not.toContain("Kasane Teto");
 expect(body.input).toBe("How is it going?");expect(body.conversationContext.tasks).toEqual([{title:"Trip planning",state:"running"}]);
 expect(native.invoke).toHaveBeenCalledTimes(1);
});
it("keeps ordinary worker inputs unchanged",async()=>{
 const adapter=new TauriHermesHarnessAdapter(()=>"unchanged-model");
 for await(const _ of adapter.prompt("worker",{text:"Return the precise result.",requestId:"worker-run"},new AbortController().signal)){}
 expect(native.invoke.mock.calls[0]?.[1].input).toBe("Return the precise result.");expect(native.invoke.mock.calls[0]?.[1]).not.toHaveProperty("conversationPersona");
});
it("passes the original conversation identity even without persona context",async()=>{
 const adapter=new TauriHermesHarnessAdapter(()=>"unchanged-model");
 for await(const _ of adapter.prompt("companion:original-session",{conversationId:"original-conversation",text:"Hi",requestId:"original-request"},new AbortController().signal)){}
 expect(native.invoke.mock.calls[0]?.[1]).toMatchObject({conversationId:"original-conversation",requestId:"original-request",input:"Hi"});
});
it("restores the recorded native companion using the original conversation",async()=>{
 native.invoke.mockImplementation(async(command,body)=>{
  if(command==="assistant_desktop_harness_start")return;
  if(body.path.endsWith("/status"))return {status:"ok",enabled:true,capability:{version:1,profileMessaging:false,nativeConversation:1}};
  if(body.path.endsWith("/session"))return {status:"ok",sessionId:"companion:preserved-session"};
  throw new Error("Unexpected operation");
 });
 const adapter=new TauriHermesHarnessAdapter(()=>"unchanged-model");
 expect(await adapter.resolveCompanionSession({cwd:"/host/work",metadata:{assistantConversationId:"original-conversation",harnessSessionId:"companion:preserved-session"}})).toBe("companion:preserved-session");
 expect(native.invoke.mock.calls.find(([_,body])=>body?.path?.endsWith("/session"))?.[1].body).toEqual({cwd:"/host/work",conversationId:"original-conversation",expectedSessionId:"preserved-session"});
});
it.each([
 ["NATIVE_CONVERSATION_UNSETTLED",HarnessOutcomeUnknownError],
 ["COMPANION_GATEWAY_UNAVAILABLE",CompanionGatewayUnavailableError],
] as const)("preserves the native refusal %s without emitting a completion",async(code,ErrorType)=>{
 native.invoke.mockRejectedValue(code);
 const adapter=new TauriHermesHarnessAdapter(()=>"unchanged-model");
 const events=[];
 await expect((async()=>{for await(const event of adapter.prompt("companion:original-session",{conversationId:"original-conversation",text:"Hi",requestId:"original-request"},new AbortController().signal))events.push(event);})()).rejects.toBeInstanceOf(ErrorType);
 expect(events.some(event=>event.kind==="complete")).toBe(false);
 expect(native.invoke).toHaveBeenCalledTimes(1);
});

it.each(["settled", "cancelled", "failed"])("projects only the correlated native human %s receipt",async status=>{
 native.invoke.mockResolvedValue({nativeHumanOutcome:1,requestId:"original-request",conversationId:"original-conversation",sessionId:"companion:original-session",status,reply:status==="settled"?"Actual committed reply.":""});
 const adapter=new TauriHermesHarnessAdapter(()=>"unchanged-model");
 const collect=async()=>{const events=[];for await(const event of adapter.prompt("companion:original-session",{conversationId:"original-conversation",text:"Original input",requestId:"original-request"},new AbortController().signal))events.push(event);return events;};
 if(status==="settled")expect((await collect()).at(-1)).toMatchObject({kind:"complete",text:"Actual committed reply.",nativeHumanOutcome:true});
 else await expect(collect()).rejects.toMatchObject({name:status==="cancelled"?"AbortError":"HarnessNativeHumanOutcomeError"});
});
it("rejects a native terminal result attributed to a different request",async()=>{
 native.invoke.mockResolvedValue({nativeHumanOutcome:1,requestId:"foreign-request",conversationId:"original-conversation",sessionId:"companion:original-session",status:"settled",reply:"Foreign reply"});
 const adapter=new TauriHermesHarnessAdapter(()=>"unchanged-model");
 await expect((async()=>{for await(const _ of adapter.prompt("companion:original-session",{conversationId:"original-conversation",text:"Hi",requestId:"original-request"},new AbortController().signal)){} })()).rejects.toBeInstanceOf(HarnessOutcomeUnknownError);
});
it("correlates native cancellation and acknowledges only its terminal receipt",async()=>{
 native.invoke.mockResolvedValue({nativeHumanOutcome:1,requestId:"original-request",conversationId:"original-conversation",sessionId:"companion:original-session",status:"cancelled"});
 const adapter=new TauriHermesHarnessAdapter(()=>"unchanged-model");
 expect(await adapter.cancel("original-request",{conversationId:"original-conversation",sessionId:"companion:original-session"})).toEqual({nativeHumanOutcome:true});
 expect(native.invoke).toHaveBeenLastCalledWith("assistant_desktop_harness_cancel",{requestId:"original-request",conversationId:"original-conversation",sessionId:"companion:original-session"});
 native.invoke.mockResolvedValue({nativeHumanOutcome:1,requestId:"foreign-request",conversationId:"original-conversation",sessionId:"companion:original-session",status:"cancelled"});
 await expect(adapter.cancel("original-request",{conversationId:"original-conversation",sessionId:"companion:original-session"})).rejects.toThrow("not confirmed");
});
it("detaches native UI observation without interrupting the admitted turn",async()=>{
 let submitted!:()=>void;const started=new Promise<void>(resolve=>submitted=resolve);
 let finish!:()=>void;const held=new Promise<void>(resolve=>finish=resolve);
 native.invoke.mockImplementation(async(command,body)=>{
  if(command==="assistant_desktop_harness_start")return;
  if(command==="assistant_desktop_harness_prompt"){submitted();await held;return {nativeHumanOutcome:1,requestId:"original-request",conversationId:"original-conversation",sessionId:"companion:original-session",status:"settled",reply:"Committed later"};}
  if(body?.path?.endsWith("/status"))return {status:"ok",enabled:true,capability:{version:1,profileMessaging:false,nativeConversation:1}};
  if(body?.path?.endsWith("/session"))return {status:"ok",sessionId:"companion:original-session"};
 });
 const adapter=new TauriHermesHarnessAdapter(()=>"unchanged-model");
 await adapter.resolveCompanionSession({metadata:{assistantConversationId:"original-conversation"}});
 const controller=new AbortController();const iterator=adapter.prompt("companion:original-session",{conversationId:"original-conversation",text:"Hi",requestId:"original-request"},controller.signal);
 const observing=iterator.next();const observed=observing.catch(error=>error);
 try {await started;controller.abort();expect(await observed).toBeInstanceOf(HarnessOutcomeUnknownError);expect(native.invoke.mock.calls.some(([command])=>command==="assistant_desktop_harness_cancel")).toBe(false);}
 finally {finish();await observed;}
});

it("recovers only a correlated native receipt through read-only IPC",async()=>{
 native.invoke.mockImplementation(async(command,body)=>{
  if(command==="assistant_desktop_harness_start")return;
  if(command==="assistant_desktop_hermes_management_request")return {status:"ok",enabled:true,capability:{version:1,profileMessaging:false,nativeConversation:1}};
  if(command==="assistant_desktop_harness_observe_human")return {nativeHumanOutcome:1,requestId:body.requestId,conversationId:body.conversationId,sessionId:body.sessionId,status:"settled",reply:"Original reply."};
  throw new Error("Unexpected execution operation");
 });
 const adapter=new TauriHermesHarnessAdapter(()=>"unchanged-model");
 const events=[];for await(const event of adapter.observeHumanTurn("companion:original-session",{conversationId:"original-conversation",requestId:"original-request"},new AbortController().signal))events.push(event);
 expect(events.at(-1)).toMatchObject({kind:"complete",text:"Original reply.",nativeHumanOutcome:true});
 expect(native.invoke.mock.calls.find(([command])=>command==="assistant_desktop_harness_observe_human")?.[1]).toEqual({sessionId:"companion:original-session",conversationId:"original-conversation",requestId:"original-request"});
 expect(native.invoke.mock.calls.some(([command])=>command==="assistant_desktop_harness_prompt"||command==="assistant_desktop_harness_create_session")).toBe(false);
});
