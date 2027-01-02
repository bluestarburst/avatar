// @vitest-environment happy-dom

import { useSyncExternalStore } from "react";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { AssistantCallPanel, type CallLevelSource } from "@assistant/ui";
import { createNativeVoiceSession } from "../src/nativeVoiceSession.js";

afterEach(cleanup);

it("keeps chat usable while mute, audio and hang-up control the same native call", async () => {
  let muted = false, speaker = true;
  const control = vi.fn(async (params: Record<string, unknown>) => {
    if (params.action === "mute") muted = Boolean(params.enabled);
    if (params.action === "speaker") speaker = Boolean(params.enabled);
    return { active: params.action !== "stop", muted, speaker };
  });
  const session = createNativeVoiceSession({ control, ensureConversation: async () => ({ conversationId: "main" }),
    sendPrompt: async () => undefined, stopPresentationSpeech() {},
    createMicrophone: () => ({ async start() {}, async stop() {}, async mute() {}, async speaker() {} }) });
  function View() {
    const state = useSyncExternalStore(session.subscribe, session.getSnapshot);
    return <><textarea aria-label="Chat message" /><button onClick={() => void session.start("pocket")}>Call Teto</button>
      <AssistantCallPanel draggable state={state} onHangUp={() => void session.stop()} onMute={() => void session.setMuted(!state.muted)} onSpeaker={() => void session.setSpeaker(state.speaker === false)} /></>;
  }
  render(<View />); const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Call Teto" }));
  await user.type(screen.getByRole("textbox", { name: "Chat message" }), "Still typing");
  expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("Still typing");
  await user.click(screen.getByRole("button", { name: "Mute microphone" }));
  expect(screen.getByRole("button", { name: "Unmute microphone" }).getAttribute("aria-pressed")).toBe("true");
  await user.click(screen.getByRole("button", { name: "Disable call audio" }));
  expect(screen.getByRole("button", { name: "Enable call audio" }).getAttribute("aria-pressed")).toBe("false");
  await user.click(screen.getByRole("button", { name: "Hang up call" }));
  expect(screen.queryByRole("region", { name: "Voice call" })).toBeNull();
  const ids = control.mock.calls.map(([request]) => request.session_id);
  expect(new Set(ids).size).toBe(1);
});

it("shows live caller words with a tentative tail while the turn is still being spoken", () => {
  const actions = { onHangUp() {}, onMute() {}, onSpeaker() {} };
  const view = render(<AssistantCallPanel state={{ active: true, pending: false, status: "Listening…",
    partial: { text: "book a table for four", stable: "book a table", tentative: "for four" } }} {...actions} />);
  expect(view.container.querySelector(".assistant-call__partial")?.textContent).toBe("book a table for four");
  expect(view.container.querySelector(".assistant-call__tentative")?.textContent).toBe("for four");
  view.rerender(<AssistantCallPanel state={{ active: true, pending: false, status: "Listening…" }} {...actions} />);
  expect(view.container.querySelector(".assistant-call__partial")).toBeNull();
});

it("draws the caller's and Avatar's voices on one waveform, and nothing of a muted microphone", () => {
  vi.useFakeTimers();
  try {
    let report!: (level: number, side: "input" | "output") => void;
    const stop = vi.fn();
    const level: CallLevelSource = listener => { report = listener; return stop; };
    const actions = { onHangUp() {}, onMute() {}, onSpeaker() {} };
    const call = { active: true, pending: false, status: "Listening…" };
    const view = render(<AssistantCallPanel level={level} state={call} {...actions} />);
    const newest = () => {
      const bar = view.container.querySelector<HTMLElement>(".assistant-call__wave i:last-child")!;
      return [bar.style.getPropertyValue("--call-input"), bar.style.getPropertyValue("--call-output")];
    };
    report(0.5, "input"); report(0.8, "output");
    vi.advanceTimersByTime(80);
    expect(newest()).toEqual(["0.50", "0.80"]);
    report(0, "output");
    vi.advanceTimersByTime(160);
    expect(newest()).toEqual(["0.50", "0.00"]);
    view.rerender(<AssistantCallPanel level={level} state={{ ...call, muted: true }} {...actions} />);
    report(0.5, "input");
    vi.advanceTimersByTime(80);
    expect(newest()).toEqual(["0.00", "0.00"]);
    view.unmount();
    expect(stop).toHaveBeenCalledTimes(2);
  } finally { vi.useRealTimers(); }
});
