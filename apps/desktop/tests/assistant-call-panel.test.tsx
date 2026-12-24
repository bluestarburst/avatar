// @vitest-environment happy-dom

import { useSyncExternalStore } from "react";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { AssistantCallPanel } from "@assistant/ui";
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
      <AssistantCallPanel compact draggable state={state} onHangUp={() => void session.stop()} onMute={() => void session.setMuted(!state.muted)} onSpeaker={() => void session.setSpeaker(state.speaker === false)} /></>;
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

it("moves the bars with the microphone only while listening", () => {
  let report: ((level: number) => void) | undefined;
  const stop = vi.fn(() => { report = undefined; });
  const level = (listener: (value: number) => void) => { report = listener; return stop; };
  const actions = { onHangUp() {}, onMute() {}, onSpeaker() {} };
  const view = render(<AssistantCallPanel level={level} state={{ active: true, pending: false, status: "Listening…" }} {...actions} />);
  const bars = view.container.querySelector<HTMLElement>(".assistant-call__bars")!;
  expect(bars.dataset.metered).toBeUndefined();
  report!(0.5);
  expect(bars.dataset.metered).toBe("");
  expect(bars.style.getPropertyValue("--assistant-call-level")).toBe("0.5");
  view.rerender(<AssistantCallPanel level={level} state={{ active: true, pending: false, status: "Teto is responding…" }} {...actions} />);
  expect(stop).toHaveBeenCalledTimes(1);
  expect(bars.dataset.metered).toBeUndefined();
});
