// @vitest-environment happy-dom
import { act, cleanup, render } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { AvatarChatLayout, chatStageLayout } from "../src/components/AvatarChatLayout.js";

vi.mock("../src/tauriBridge.js", () => ({isTauriEnvironment: () => true}));

it("gives a tall window's spare room to the model and never narrows the chat for it", () => {
  // The owner's full-screen window: the model used to stop at 360px wide and about half the height.
  expect(chatStageLayout(1850, 1160)).toEqual({ chat: 720, panel: 733 });
  expect(chatStageLayout(1200, 1160)).toEqual({ chat: 720, panel: 432 });
  expect(chatStageLayout(900, 1160)).toEqual({ chat: 600, panel: 300 });
  expect(chatStageLayout(2400, 500)).toEqual({ chat: 720, panel: 360 });
  for (let width = 300; width <= 3000; width += 50) {
    const { chat, panel } = chatStageLayout(width, 1400);
    expect(chat + panel).toBeLessThanOrEqual(width + 1);
  }
});

it("shows the panel only with a frame, recovers delayed focus and rejects frames from the previous window session", () => {
  vi.useFakeTimers();
  let focused = false;
  const sent: Array<{session:string}> = [];
  const paint = vi.fn();
  let receive!: (data: unknown) => void;
  vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({putImageData: paint} as unknown as CanvasRenderingContext2D);
  vi.stubGlobal("ImageData", class {width = 360; height = 540;});
  vi.stubGlobal("BroadcastChannel", class {
    onmessage!: (event: {data:unknown}) => void;
    constructor(){ receive = data => this.onmessage({data}); }
    postMessage(data: {session:string}) { sent.push(data); }
    close() {}
  });
  try {
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    const {container} = render(<section><AvatarChatLayout active>Chat</AvatarChatLayout></section>);
    const harness = container.querySelector("section")!;
    const state = () => container.querySelector("[data-avatar-panel]")!.getAttribute("data-avatar-panel");
    const shown = (value: boolean) => expect(state()).toBe(value ? "shown" : "hidden");
    window.dispatchEvent(new Event("focus"));
    focused = true;
    act(() => { vi.advanceTimersByTime(350); });
    const session = sent[0].session;
    const frame = new ImageData(360, 540);
    shown(false);
    expect(container.querySelector("aside")).toBeNull();
    act(() => receive({session,frame}));
    shown(true);
    expect(container.querySelector("aside canvas")).not.toBeNull();
    expect(paint).toHaveBeenCalled();
    // The composer follows the chat column.
    expect(harness.style.getPropertyValue("--assistant-chat-offset")).not.toBe("");
    const painted = paint.mock.calls.length;
    focused = false;
    act(() => { window.dispatchEvent(new Event("blur")); });
    shown(false);
    expect(harness.style.getPropertyValue("--assistant-chat-offset")).toBe("");
    focused = true;
    act(() => { vi.advanceTimersByTime(350); });
    act(() => receive({session,frame}));
    shown(false);
    expect(paint).toHaveBeenCalledTimes(painted);
    act(() => receive({session:sent.at(-1)!.session,frame}));
    shown(true);
  } finally {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});
