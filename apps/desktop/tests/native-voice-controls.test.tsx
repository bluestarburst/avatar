// @vitest-environment happy-dom

import { useSyncExternalStore } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { NativeVoiceControls } from "../src/components/NativeVoiceControls.js";
import { createNativeVoiceSession } from "../src/nativeVoiceSession.js";

afterEach(cleanup);

it("requires an explicit start, shows native preparation, and leaves a clear stop action after listening starts", async () => {
  let confirm!: (value: unknown) => void;
  const preparation = new Promise(resolve => { confirm = resolve; });
  const control = vi.fn(async (params: Record<string, unknown>) => params.action === "start" ? preparation : { active: false });
  const session = createNativeVoiceSession({ control, ensureConversation: async () => ({ conversationId: "main" }),
    sendPrompt: async () => undefined, stopPresentationSpeech() {},
    createMicrophone: () => ({ async start() {}, async stop() {}, async mute() {}, async speaker() {} }) });
  function View() {
    const state = useSyncExternalStore(session.subscribe, session.getSnapshot);
    return <NativeVoiceControls state={state} disabled={false} onStart={() => void session.start("pocket")} onStop={() => void session.stop()} />;
  }
  render(<View />);
  expect(control).not.toHaveBeenCalled();
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Start voice" }));
  expect(screen.getByRole("status").textContent).toContain("Preparing");
  expect((screen.getByRole("button", { name: "Stop voice" }) as HTMLButtonElement).disabled).toBe(false);
  confirm({ active: true });
  const stop = await screen.findByRole("button", { name: "Stop voice" });
  await vi.waitFor(() => expect((stop as HTMLButtonElement).disabled).toBe(false));
  await vi.waitFor(() => expect(screen.getByRole("status").textContent).toContain("Listening"));
  await user.click(stop);
  await screen.findByRole("button", { name: "Start voice" });
  expect(control.mock.calls.map(([params]) => params.action)).toEqual(["start", "stop"]);
});
