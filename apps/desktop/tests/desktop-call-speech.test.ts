import { expect, it, vi } from "vitest";
import type { LocalTtsEngine, LocalTtsState } from "@assistant/core/browser";
import type { CanonicalConversationMessage } from "@assistant/core/conversation";
import { createDesktopCallSpeech } from "../src/desktopCallSpeech.js";

/** Plays every clause until told to finish it, the way a speaker does. */
function fixture(model: "pocket" | "omnivoice" = "pocket") {
  const listeners = new Set<(state: LocalTtsState) => void>();
  const finish: (() => void)[] = [];
  let abort = new AbortController();
  const engine = {
    activate: vi.fn(), setFloor: vi.fn(), heardFraction: () => 0.5,
    subscribe(listener: (state: LocalTtsState) => void) { listeners.add(listener); return () => listeners.delete(listener); },
    async stop() { abort.abort(); },
    async playStreamed(feed: Parameters<LocalTtsEngine["playStreamed"]>[0]) {
      abort = new AbortController();
      const { signal } = abort;
      await feed(signal, { append() {}, finish() {}, async wav() {} });
      listeners.forEach(listener => listener({ phase: "playing", message: "" }));
      await new Promise<void>((resolve, reject) => { finish.push(resolve); signal.addEventListener("abort", () => reject(new DOMException("", "AbortError"))); });
    },
  };
  const stream = vi.fn(async (_id: string, _text: string, _signal: AbortSignal, onPcm: (pcm: Uint8Array) => Promise<void>) => { await onPcm(new Uint8Array(4)); return "streamed" as const; });
  const render = vi.fn(async () => new Uint8Array(100));
  const playback = vi.fn(), onError = vi.fn();
  const speech = createDesktopCallSpeech({ stream, render, playback, onError, settings: () => ({ model, speed: 1 }), engine: engine as unknown as LocalTtsEngine });
  const observe = (id: string, text: string, audible = true, at = Date.now() + 1000) => {
    const time = new Date(at).toISOString();
    const message: CanonicalConversationMessage = { messageId: id, conversationId: "main", messageOrdinal: "1", role: "assistant", authorDeviceId: null,
      commandId: null, runId: "run", status: "final", text, finishReason: "stop", createdAt: time, finalizedAt: time, parts: [] };
    speech.observe({ messages: [message], streaming: [] } as unknown as Parameters<typeof speech.observe>[0], audible);
  };
  return { speech, engine, stream, render, playback, onError, finish, observe };
}

it("speaks replies written during the call and names each clause to Hermes", async () => {
  const { speech, stream, playback, finish, observe } = fixture();
  observe("before", "No call yet.");
  speech.begin();
  observe("old", "An older reply.", true, Date.now() - 60_000);
  observe("reply", "First sentence. Second sentence.");
  await vi.waitFor(() => expect(finish).toHaveLength(1));
  expect(stream.mock.calls.map(call => call[1])).toEqual(["First sentence.", "Second sentence."]); // The next clause is prepared early, once.
  finish[0]!();
  await vi.waitFor(() => expect(finish).toHaveLength(2));
  finish[1]!();
  await vi.waitFor(() => expect(playback.mock.calls).toEqual([
    [true, { text: "First sentence." }], [false, {}], [true, { text: "Second sentence." }], [false, {}],
  ]));
  expect(stream).toHaveBeenCalledTimes(2);
  speech.end();
});

it("holds and resumes on request, and on an interruption reports what was heard and drops the rest", async () => {
  const { speech, engine, playback, finish, observe } = fixture();
  speech.begin();
  observe("reply", "One two three four. Five six.");
  await vi.waitFor(() => expect(finish).toHaveLength(1));
  speech.follow("pause"); speech.follow("play");
  expect(engine.setFloor.mock.calls).toEqual([["pause"], ["play"]]);
  playback.mockClear();
  speech.follow("stop");
  await vi.waitFor(() => expect(engine.setFloor).toHaveBeenLastCalledWith("play"));
  observe("reply", "One two three four. Five six.");
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(playback.mock.calls).toEqual([[false, { heard: "One two" }]]);
  expect(finish).toHaveLength(1);
  observe("next", "Next answer.");
  await vi.waitFor(() => expect(playback).toHaveBeenLastCalledWith(true, { text: "Next answer." }));
  speech.end();
});

it("stays silent while the speaker is off, and renders OmniVoice as one clip", async () => {
  const { speech, stream, render, playback, finish, observe } = fixture("omnivoice");
  speech.begin();
  observe("quiet", "Not aloud.", false);
  observe("aloud", "Aloud.");
  await vi.waitFor(() => expect(finish).toHaveLength(1));
  expect(render).toHaveBeenCalledOnce();
  expect(stream).not.toHaveBeenCalled();
  expect(playback.mock.calls).toEqual([[true, { text: "Aloud." }]]);
  speech.end();
  expect(playback).toHaveBeenLastCalledWith(false, { heard: undefined });
});
