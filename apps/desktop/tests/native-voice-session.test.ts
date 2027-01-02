import { expect, it, vi } from "vitest";
import type { CallAudioSource } from "@assistant/core/browser";
import { createNativeVoiceSession } from "../src/nativeVoiceSession.js";

const silentMicrophone = (): CallAudioSource => ({ async start() {}, async stop() {}, async mute() {}, async speaker() {} });

function microphone() {
  let hear!: (pcm: string) => void, state!: Parameters<CallAudioSource["start"]>[2];
  const source = { start: vi.fn<CallAudioSource["start"]>(async (_id, audio, notify) => { hear = audio; state = notify; }),
    stop: vi.fn(async () => undefined), mute: vi.fn(async () => undefined), speaker: vi.fn(async () => undefined) };
  return { source, hear: (pcm = "AAAA") => hear(pcm), lose: (error: string) => state({ active: false, muted: false, speaker: true, error }) };
}

it("lends Hermes this page's microphone and follows the floor it returns with each frame", async () => {
  const mic = microphone();
  const floors = ["play", "pause", "pause", "stop"];
  const control = vi.fn(async (params: Record<string, unknown>) => params.action === "audio"
    ? { active: true, floor: floors[params.sequence as number] } : { active: params.action !== "stop", floor: "play" });
  const onFloor = vi.fn();
  const session = createNativeVoiceSession({ control, ensureConversation: async () => ({ conversationId: "main" }),
    sendPrompt: async () => undefined, stopPresentationSpeech() {}, createMicrophone: () => mic.source, onFloor });
  await session.start("pocket");
  expect(session.getSnapshot()).toMatchObject({ active: true, remote: false, conversationId: "main" });
  for (let sequence = 0; sequence < 4; sequence++) {
    mic.hear();
    await vi.waitFor(() => expect(control).toHaveBeenCalledWith(expect.objectContaining({ action: "audio", sequence, pcm: "AAAA" })));
    await Promise.resolve();
  }
  await vi.waitFor(() => expect(onFloor.mock.calls).toEqual([["pause"], ["stop"]]));
  await session.setPlaying(false, { heard: "Only this much" });
  expect(control).toHaveBeenLastCalledWith({ action: "playback", session_id: session.getSnapshot().sessionId, enabled: false, heard: "Only this much" });
  expect(onFloor).toHaveBeenLastCalledWith("play");
  expect(session.getSnapshot().active).toBe(true); // An interruption never ends the call.
  await session.stop();
  expect(mic.source.stop).toHaveBeenCalledOnce();
  const sent = control.mock.calls.length;
  mic.hear();
  expect(control).toHaveBeenCalledTimes(sent);
});

it("asks for the next turn to be prepared when the call opens and while the caller speaks", async () => {
  const mic = microphone();
  const control = vi.fn(async (params: Record<string, unknown>) => ({ active: params.action !== "stop", speaking: params.sequence === 1 }));
  const onSpeaking = vi.fn();
  const session = createNativeVoiceSession({ control, ensureConversation: async () => ({ conversationId: "main" }),
    sendPrompt: async () => undefined, stopPresentationSpeech() {}, createMicrophone: () => mic.source, onSpeaking });
  await session.start("pocket");
  expect(onSpeaking.mock.calls).toEqual([["main"]]);
  for (let sequence = 0; sequence < 2; sequence++) {
    mic.hear();
    await vi.waitFor(() => expect(control).toHaveBeenCalledWith(expect.objectContaining({ action: "audio", sequence })));
  }
  await vi.waitFor(() => expect(onSpeaking).toHaveBeenCalledTimes(2));
  await session.stop();
});

it("says the microphone did not open when Hermes gives up on a call that never sent sound", async () => {
  let opened!: () => void;
  const mic = { ...silentMicrophone(), start: vi.fn(() => new Promise<void>(done => { opened = done; })), stop: vi.fn(async () => undefined) };
  const session = createNativeVoiceSession({ control: async params => ({ active: params.action !== "stop" }),
    ensureConversation: async () => ({ conversationId: "main" }), sendPrompt: async () => undefined, stopPresentationSpeech() {}, createMicrophone: () => mic });
  const starting = session.start("pocket");
  await vi.waitFor(() => expect(mic.start).toHaveBeenCalled());
  session.applyEvent({ type: "voice.status", sessionId: session.getSnapshot().sessionId, payload: { state: "idle" } } as Parameters<typeof session.applyEvent>[0]);
  opened();
  await starting;
  expect(session.getSnapshot()).toMatchObject({ active: false, error: expect.stringContaining("microphone did not open") });
  expect(mic.stop).toHaveBeenCalled();
});

it("never opens this page's microphone for a paired device's call", async () => {
  const createMicrophone = vi.fn(silentMicrophone);
  const session = createNativeVoiceSession({ control: async () => ({ active: true }), ensureConversation: async () => ({ conversationId: "main" }),
    sendPrompt: async () => undefined, stopPresentationSpeech() {}, createMicrophone });
  await session.start("pocket", { sessionId: crypto.randomUUID() });
  expect(session.getSnapshot()).toMatchObject({ active: true, remote: true });
  expect(createMicrophone).not.toHaveBeenCalled();
});

it.each(["denied", "lost"])("ends the call and says why when the microphone is %s", async fault => {
  const mic = microphone();
  if (fault === "denied") mic.source.start.mockRejectedValue(new Error("Allow microphone access"));
  const control = vi.fn(async (params: Record<string, unknown>) => ({ active: params.action !== "stop" }));
  const session = createNativeVoiceSession({ control, ensureConversation: async () => ({ conversationId: "main" }),
    sendPrompt: async () => undefined, stopPresentationSpeech() {}, createMicrophone: () => mic.source });
  await session.start("pocket");
  if (fault === "lost") mic.lose("Allow microphone access");
  await vi.waitFor(() => expect(session.getSnapshot()).toMatchObject({ active: false, error: expect.stringContaining("Allow microphone access") }));
  expect(control).toHaveBeenLastCalledWith(expect.objectContaining({ action: "stop" }));
  expect(mic.source.stop).toHaveBeenCalled();
});

it("hangs up during preparation without starting a microphone after cancellation", async () => {
  let finish!: (value: { conversationId: string }) => void;
  const conversation = new Promise<{ conversationId: string }>(resolve => { finish = resolve; });
  const control = vi.fn(async () => ({ active: true }));
  const session = createNativeVoiceSession({ control, ensureConversation: () => conversation,
    sendPrompt: async () => undefined, stopPresentationSpeech() {}, createMicrophone: silentMicrophone });
  const start = session.start("pocket");
  const stop = session.stop();
  finish({ conversationId: "main" });
  await Promise.all([start, stop]);
  expect(control).not.toHaveBeenCalled();
  expect(session.getSnapshot().active).toBe(false);
});

it("fences a submitted native start before waiting for model preparation to finish", async () => {
  let rejectStart!: (error: Error) => void;
  const starting = new Promise<never>((_resolve, reject) => { rejectStart = reject; });
  const control = vi.fn(async (params: Record<string, unknown>) => params.action === "start" ? starting : { active: false });
  const session = createNativeVoiceSession({ control, ensureConversation: async () => ({ conversationId: "main" }),
    sendPrompt: async () => undefined, stopPresentationSpeech() {}, createMicrophone: silentMicrophone });
  const start = session.start("pocket");
  await vi.waitFor(() => expect(control).toHaveBeenCalledOnce());
  const stop = session.stop();
  await vi.waitFor(() => expect(control).toHaveBeenCalledWith(expect.objectContaining({ action: "stop" })));
  rejectStart(new Error("This voice start was cancelled"));
  await Promise.all([start, stop]);
  expect(session.getSnapshot()).toMatchObject({ active: false, pending: false });
  expect(session.getSnapshot().error).toBeUndefined();
});

it("projects confirmed mute/audio controls and ignores transcripts after hang-up was requested", async () => {
  const control = vi.fn(async (params: Record<string, unknown>) => ({ active: params.action !== "stop",
    muted: params.action === "mute" ? params.enabled : false, speaker: params.action === "speaker" ? params.enabled : true }));
  const sendPrompt = vi.fn(async () => undefined);
  const session = createNativeVoiceSession({ control, ensureConversation: async () => ({ conversationId: "main" }),
    sendPrompt, stopPresentationSpeech() {}, createMicrophone: silentMicrophone });
  await session.start("pocket");
  await session.setMuted(true);
  expect(session.getSnapshot().muted).toBe(true);
  const id = session.getSnapshot().sessionId!;
  session.applyEvent({ type: "voice.transcript", sessionId: id, payload: { text: "Muted speech" } });
  expect(sendPrompt).not.toHaveBeenCalled();
  await session.setSpeaker(false);
  expect(session.getSnapshot().speaker).toBe(false);
  const stop = session.stop();
  session.applyEvent({ type: "voice.transcript", sessionId: id, payload: { text: "Too late" } });
  await stop;
  expect(sendPrompt).not.toHaveBeenCalled();
  expect(session.getSnapshot().active).toBe(false);
});

it("shows caller partials as agreed stable and tentative words, then clears them at the final transcript", async () => {
  const control = vi.fn(async (params: Record<string, unknown>) => ({ active: params.action === "start" }));
  const session = createNativeVoiceSession({ control, ensureConversation: async () => ({ conversationId: "main" }),
    sendPrompt: async () => undefined, stopPresentationSpeech() {}, createMicrophone: silentMicrophone });
  await session.start("pocket");
  const id = session.getSnapshot().sessionId!;
  session.applyEvent({ type: "voice.partial", sessionId: "stale", payload: { text: "Ignore me" } });
  expect(session.getSnapshot().partial).toBeUndefined();
  session.applyEvent({ type: "voice.partial", sessionId: id, payload: { text: "book a table" } });
  expect(session.getSnapshot().partial).toEqual({ text: "book a table", stable: "", tentative: "book a table" });
  session.applyEvent({ type: "voice.partial", sessionId: id, payload: { text: "book a table for four" } });
  expect(session.getSnapshot().partial).toEqual({ text: "book a table for four", stable: "book a table", tentative: "for four" });
  session.applyEvent({ type: "voice.transcript", sessionId: id, payload: { text: "book a table for four" } });
  expect(session.getSnapshot().partial).toBeUndefined();
  session.applyEvent({ type: "voice.partial", sessionId: id, payload: { text: "another question" } });
  session.applyEvent({ type: "voice.status", sessionId: id, payload: { state: "listening" } });
  expect(session.getSnapshot().partial).toBeUndefined();
});

it("delivers successive native transcripts to the same main chat without rearming capture or playing them twice", async () => {
  const control = vi.fn(async (params: Record<string, unknown>) => ({ active: params.action === "start" }));
  const ensureConversation = vi.fn(async () => ({ conversationId: "main-companion" }));
  const sendPrompt = vi.fn(async () => undefined), stopPresentationSpeech = vi.fn();
  const session = createNativeVoiceSession({ control, ensureConversation, sendPrompt, stopPresentationSpeech, createMicrophone: silentMicrophone });
  await session.start("pocket"); await session.start("omnivoice");
  expect(stopPresentationSpeech).toHaveBeenCalledOnce();
  const id = session.getSnapshot().sessionId!;
  session.applyEvent({ type: "voice.transcript", sessionId: "stale", payload: { text: "Ignore me" } });
  for (const text of ["Hello Teto", "Continue our conversation"]) {
    session.applyEvent({ type: "voice.transcript", sessionId: id, payload: { text } });
    session.applyEvent({ type: "voice.status", sessionId: id, payload: { state: "listening" } });
  }
  expect(sendPrompt.mock.calls).toEqual([["Hello Teto", "main-companion", { callId: expect.any(String), remote: false }], ["Continue our conversation", "main-companion", { callId: expect.any(String), remote: false }]]);
  expect(control.mock.calls).toEqual([[{ action: "start", model: "pocket", session_id: id }]]);
  expect(session.getSnapshot()).toMatchObject({ active: true, status: "Listening…" });
  session.applyEvent({ type: "voice.transcript", sessionId: id, payload: { stop_phrase: true, text: "stop" } });
  expect(sendPrompt).toHaveBeenCalledTimes(2);
  expect(session.getSnapshot().active).toBe(false);
});

it("retains microphone ownership after disconnect or ambiguous start until the exact Stop is confirmed", async () => {
  const control = vi.fn(async (_params: Record<string, unknown>): Promise<unknown> => { throw new Error("Connection lost"); });
  const session = createNativeVoiceSession({ control, ensureConversation: async () => ({ conversationId: "main" }),
    sendPrompt: async () => undefined, stopPresentationSpeech() {}, createMicrophone: silentMicrophone });
  await session.start("omnivoice");
  const id = session.getSnapshot().sessionId!;
  expect(session.getSnapshot()).toMatchObject({ active: true, pending: false });
  session.applyEvent({ type: "gateway.disconnected" });
  expect(session.getSnapshot().active).toBe(true);
  control.mockResolvedValue({ active: false });
  await session.stop();
  expect(control).toHaveBeenLastCalledWith({ action: "stop", session_id: id });
  expect(session.getSnapshot().active).toBe(false);
});

it("ends a call left over from before the page reloaded instead of pretending it still listens", async () => {
  const control = vi.fn(async (params: Record<string, unknown>) => params.action === "status"
    ? { active: true, sessionId: "existing-capture" } : { active: false });
  const session = createNativeVoiceSession({ control, ensureConversation: async () => ({ conversationId: "main" }),
    sendPrompt: async () => undefined, stopPresentationSpeech() {}, createMicrophone: silentMicrophone });
  await session.refresh();
  expect(control.mock.calls).toEqual([[{ action: "status" }], [{ action: "stop", session_id: "existing-capture" }]]);
  expect(session.getSnapshot().active).toBe(false);
});

it("recovers the native capture identity when a missed status response preceded Start", async () => {
  const control = vi.fn(async (params: Record<string, unknown>) => {
    if (params.action === "status") return { active: true, sessionId: "native-owner" };
    if (params.action === "stop" && params.session_id === "native-owner") return { active: false };
    throw new Error("Hermes already owns voice");
  });
  const session = createNativeVoiceSession({ control, ensureConversation: async () => ({ conversationId: "main" }),
    sendPrompt: async () => undefined, stopPresentationSpeech() {}, createMicrophone: silentMicrophone });
  await session.start("pocket");
  expect(session.getSnapshot()).toMatchObject({ active: true, pending: false, sessionId: "native-owner" });
  await session.stop();
  expect(session.getSnapshot().active).toBe(false);
});

it("does not claim the microphone stopped without a native inactive acknowledgement", async () => {
  const control = vi.fn(async () => ({ active: true }));
  const session = createNativeVoiceSession({ control, ensureConversation: async () => ({ conversationId: "main" }),
    sendPrompt: async () => undefined, stopPresentationSpeech() {}, createMicrophone: silentMicrophone });
  await session.start("pocket");
  await session.stop();
  expect(session.getSnapshot()).toMatchObject({ active: true, pending: false, status: "Could not confirm voice stopped" });
  control.mockResolvedValue({ active: false });
  await session.stop();
  expect(session.getSnapshot().active).toBe(false);
});

it("stops native capture on delivery failure rather than listening without a working chat", async () => {
  const control = vi.fn(async (params: Record<string, unknown>) => ({ active: params.action === "start" }));
  const session = createNativeVoiceSession({ control, ensureConversation: async () => ({ conversationId: "main" }),
    sendPrompt: async () => { throw new Error("Chat unavailable"); }, stopPresentationSpeech() {}, createMicrophone: silentMicrophone });
  await session.start("pocket"); const id = session.getSnapshot().sessionId!;
  session.applyEvent({ type: "voice.transcript", sessionId: id, payload: { text: "Hello" } });
  await vi.waitFor(() => expect(session.getSnapshot().active).toBe(false));
  expect(control).toHaveBeenLastCalledWith({ action: "stop", session_id: id });
  expect(session.getSnapshot().error).toContain("Chat unavailable");
});

it.each(["stop", "idle"] as const)("reports a call's length once its last words are handed over, when it ends by %s", async how => {
  const control = vi.fn(async (params: Record<string, unknown>) => ({ active: params.action === "start" }));
  const onEnded = vi.fn();
  let handedOver!: () => void;
  const session = createNativeVoiceSession({ control, ensureConversation: async () => ({ conversationId: "main" }), onEnded,
    sendPrompt: () => new Promise<void>(resolve => { handedOver = resolve; }), stopPresentationSpeech() {}, createMicrophone: silentMicrophone });
  await session.start("pocket", { sessionId: "silent-call" });
  await session.stop();
  await session.start("pocket", { sessionId: "call" });
  session.applyEvent({ type: "voice.transcript", sessionId: "call", payload: { text: "Goodbye" } });
  if (how === "stop") await session.stop();
  else session.applyEvent({ type: "voice.status", sessionId: "call", payload: { state: "idle" } });
  expect(session.getSnapshot().active).toBe(false);
  expect(onEnded).not.toHaveBeenCalled();
  handedOver();
  await vi.waitFor(() => expect(onEnded).toHaveBeenCalledExactlyOnceWith({ callId: "call", conversationId: "main", durationMs: expect.any(Number) }));
});
