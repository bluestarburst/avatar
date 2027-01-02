// @vitest-environment happy-dom
import {afterEach,expect,it,vi} from "vitest";
import {useState} from "react";
import {act,cleanup,fireEvent,render,screen} from "@testing-library/react";
import {PromptComposer} from "../src/components/PromptComposer.js";
import {BeautifulMessage} from "@assistant/beautiful-ui/site/BeautifulMessage";
import {LocalSpeechEngine} from "../src/localSpeechEngine.js";
import {LivePromptBar} from "@assistant/beautiful-ui/primitives/LivePromptBar";
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});
it("shows live dictation text above the field with a tentative tail", () => {
  const noop = () => {};
  const view = render(<LivePromptBar value="" disabled={false} placeholder="Message Avatar" canSend={false}
    partial={{ stable: "book a table", tentative: "for four" }} onChange={noop} onKeyDown={noop}
    onSubmit={event => event.preventDefault()} />);
  const partial = view.container.querySelector(".composer-partial")!;
  expect(partial.textContent).toBe("book a table for four");
  expect(partial.querySelector(".composer-partial__tentative")?.textContent).toBe("for four");
  view.rerender(<LivePromptBar value="" disabled={false} placeholder="Message Avatar" canSend={false}
    onChange={noop} onKeyDown={noop} onSubmit={event => event.preventDefault()} />);
  expect(view.container.querySelector(".composer-partial")).toBeNull();
});

it("offers Stop only while a response is busy, never for an idle interrupted affordance alone",()=>{
 const onCancel=vi.fn(),onSend=vi.fn();
 const props={minimal:true,busy:false,ready:true,onCancel,onSend,onVoiceStart:()=>{}};
 // Idle with canCancel false: Message Avatar / send, no Stop (desktop gates canCancel on conversationBusy).
 const view=render(<PromptComposer {...props} canCancel={false}/>);
 expect(screen.queryByRole("button",{name:"Stop response"})).toBeNull();
 expect(document.querySelector(".composer-status")).toBeNull();
 expect(screen.queryByText(/outcome unknown|is working/i)).toBeNull();
 // Busy work still shows Stop without a status line.
 view.rerender(<PromptComposer {...props} busy canCancel/>);
 expect(screen.getByRole("button",{name:"Stop response"})).toBeTruthy();
 fireEvent.click(screen.getByRole("button",{name:"Stop response"}));
 expect(onCancel).toHaveBeenCalledTimes(1);expect(onSend).not.toHaveBeenCalled();
 view.rerender(<PromptComposer {...props} canCancel={false}/>);
 expect(screen.queryByRole("button",{name:"Stop response"})).toBeNull();
 view.rerender(<PromptComposer {...props} ready={false}/>);
 expect(screen.queryByText(/draft here while your host connects/i)).toBeNull();
 expect(screen.queryByRole("alert")).toBeNull();
});

it("expires dictation errors and lets the user dismiss them or retry", async () => {
  vi.useFakeTimers();
  const prepare = vi.spyOn(LocalSpeechEngine.prototype, "prepare")
    .mockRejectedValue(new Error("Microphone permission denied"));
  const noop = () => {};
  render(<PromptComposer busy={false} ready onSend={noop} onCancel={noop} onVoiceStart={noop} />);
  const record = () => act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Record voice locally" }));
  });

  await record();
  expect(screen.getByRole("alert").textContent).toBe("Microphone permission denied");
  act(() => vi.advanceTimersByTime(4999));
  expect(screen.getByRole("alert")).toBeTruthy();
  act(() => vi.advanceTimersByTime(1));
  expect(screen.queryByRole("alert")).toBeNull();

  await record();
  fireEvent.click(screen.getByRole("button", { name: "Dismiss voice error" }));
  expect(screen.queryByRole("alert")).toBeNull();

  await record();
  prepare.mockImplementationOnce(() => new Promise(() => {}));
  await record();
  expect(screen.queryByRole("alert")).toBeNull();
});

it("restarts the notice timer when a new Hermes call error arrives", () => {
  vi.useFakeTimers();
  const noop = () => {};
  const props = { busy: false, ready: true, onSend: noop, onCancel: noop, onVoiceStart: noop };
  const call = { active: false, pending: false, toggle: async () => {} };
  const view = render(<PromptComposer {...props} nativeVoice={{ ...call, pending: true }} />);
  expect(screen.queryByRole("alert")).toBeNull();

  view.rerender(<PromptComposer {...props} nativeVoice={{ ...call, error: "Hermes could not start voice" }} />);
  expect(screen.getByRole("alert").textContent).toBe("Hermes could not start voice");
  act(() => vi.advanceTimersByTime(4000));
  view.rerender(<PromptComposer {...props} nativeVoice={{ ...call, error: "Hermes lost the voice connection" }} />);
  act(() => vi.advanceTimersByTime(1000));
  expect(screen.getByRole("alert").textContent).toBe("Hermes lost the voice connection");
  act(() => vi.advanceTimersByTime(4000));
  expect(screen.queryByRole("alert")).toBeNull();
});
it("routes the call button through Hermes and keeps hang-up reachable while the host is unavailable",()=>{
 const prepare=vi.spyOn(LocalSpeechEngine.prototype,"prepare");
 const toggle=vi.fn(async()=>{}),onCancel=vi.fn(),onVoiceStart=vi.fn();
 const props={minimal:true,busy:true,ready:true,onCancel,onSend:vi.fn(),onVoiceStart,
  nativeVoice:{active:false,pending:false,toggle}};
 const view=render(<PromptComposer {...props}/>);
 fireEvent.click(screen.getByRole("button",{name:"Start call"}));
 expect(toggle).toHaveBeenCalledOnce();expect(prepare).not.toHaveBeenCalled();
 expect(onCancel).not.toHaveBeenCalled();expect(onVoiceStart).not.toHaveBeenCalled();
 view.rerender(<PromptComposer {...props} ready={false} nativeVoice={{active:true,pending:false,toggle}}/>);
 const stop=screen.getByRole("button",{name:"Hang up call"}) as HTMLButtonElement;
 expect(stop.disabled).toBe(false);fireEvent.click(stop);expect(toggle).toHaveBeenCalledTimes(2);
 prepare.mockRestore();
});

const field=()=>screen.getByRole("textbox",{name:"Message to Avatar"}) as HTMLTextAreaElement;
const pressEnter=async()=>{await act(async()=>{fireEvent.keyDown(field(),{key:"Enter"});});};
/** The draft lives with its owner, as it does in the app: only the owner can accept a prompt and clear it. */
function Owned({ready,closed,send}:{ready:boolean;closed?:boolean;send(text:string):Promise<void>}){
 const [draft,setDraft]=useState("");
 return <PromptComposer busy={false} ready={ready} closed={closed} draft={draft} onDraftChange={setDraft}
  onSend={async text=>{await send(text);setDraft("");}} onCancel={()=>{}} onVoiceStart={()=>{}}/>;
}
it("keeps a submitted message in the box until the host accepts it",async()=>{
 let refuse!:(error:Error)=>void,accept!:()=>void;
 const send=vi.fn<(text:string)=>Promise<void>>()
  .mockImplementationOnce(()=>new Promise((_,reject)=>{refuse=reject;}))
  .mockImplementationOnce(()=>new Promise(resolve=>{accept=resolve;}));
 render(<Owned ready send={send}/>);
 fireEvent.change(field(),{target:{value:"Do not lose me"}});
 await pressEnter();
 expect(field().value).toBe("Do not lose me");
 await pressEnter();
 expect(send).toHaveBeenCalledTimes(1);
 await act(async()=>refuse(new Error("The host is restarting.")));
 expect(field().value).toBe("Do not lose me");
 await pressEnter();
 await act(async()=>accept());
 expect(send).toHaveBeenCalledTimes(2);
 expect(field().value).toBe("");
});
it("keeps taking text through a readiness re-check and sends it only once ready",async()=>{
 const send=vi.fn(async(_text:string)=>{});
 const view=render(<Owned ready send={send}/>);
 fireEvent.change(field(),{target:{value:"Half a"}});
 view.rerender(<Owned ready={false} send={send}/>);
 // A disabled box would drop every key typed from here on.
 expect(field().disabled).toBe(false);
 fireEvent.change(field(),{target:{value:"Half a sentence"}});
 await pressEnter();
 expect(send).not.toHaveBeenCalled();
 expect(field().value).toBe("Half a sentence");
 view.rerender(<Owned ready send={send}/>);
 await pressEnter();
 expect(send).toHaveBeenCalledExactlyOnceWith("Half a sentence");
 expect(field().value).toBe("");
});
it("stays read-only before it was ever ready, and on a thread that takes no prompts",()=>{
 const send=vi.fn(async()=>{});
 const view=render(<Owned ready={false} send={send}/>);
 expect(field().disabled).toBe(true);
 view.rerender(<Owned ready send={send}/>);
 view.rerender(<Owned ready={false} closed send={send}/>);
 expect(field().disabled).toBe(true);
});
it("shows a run only as the transcript's thinking animation and an error mark, never as composer text",()=>{
 const noop=()=>{};
 const row=(status:"streaming"|"error",parts:object[]=[])=>({id:"m1",role:"assistant" as const,text:"",status,parts} as never);
 const view=render(<><BeautifulMessage message={row("streaming")} pending speaking={false} onSpeak={noop} onStopSpeaking={noop}/>
  <PromptComposer busy ready onCancel={noop} onSend={noop} onVoiceStart={noop}/></>);
 expect(screen.getByText("Thinking")).toBeTruthy();
 expect(document.querySelector(".composer-status")).toBeNull();
 view.rerender(<><BeautifulMessage message={row("error")} pending={false} speaking={false} onSpeak={noop} onStopSpeaking={noop}/>
  <PromptComposer busy={false} ready onCancel={noop} onSend={noop} onVoiceStart={noop}/></>);
 expect(screen.getByRole("button",{name:"Message failed"})).toBeTruthy();
 expect(screen.queryByText(/could not complete/)).toBeNull();
 expect(screen.queryByText("Thinking")).toBeNull();
 expect(document.querySelector(".composer-status")).toBeNull();
});
