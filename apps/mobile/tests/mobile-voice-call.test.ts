import { expect, it, vi } from "vitest";
import { callVoiceModel, createMobileVoiceCall } from "../src/mobileVoiceCall.js";
import type { CallAudioSource } from "@assistant/core/browser";
import type { VoiceCallRequest } from "@assistant/core/conversation";

it("sends ordered, bounded microphone input and releases capture when native iOS ends the call", async () => {
  let audio!: (pcm: string) => void;
  let native!: Parameters<CallAudioSource["start"]>[2];
  const source: CallAudioSource = { start: async (_id, frame, state) => { audio = frame; native = state; },
    stop: vi.fn(async () => undefined), mute: async enabled => { native({ active: true, muted: enabled, speaker: false }); }, speaker: async () => undefined };
  const control = vi.fn(async (request: VoiceCallRequest) => ({ active: request.action !== "stop", pending: false, status: "Listening…", muted: request.action === "mute" ? request.enabled : false }));
  const call = createMobileVoiceCall({ control, createAudio: () => source, stopSpeech: vi.fn() });
  await call.start("main-companion", "pocket");
  audio("AAAA"); audio("AAAA");
  await vi.waitFor(() => expect(control.mock.calls.filter(([request]) => request.action === "audio")).toHaveLength(2));
  expect(control.mock.calls.filter(([request]) => request.action === "audio").map(([request]) => request.action === "audio" && request.sequence)).toEqual([0, 1]);
  await call.setMuted(true);
  expect(call.getSnapshot().muted).toBe(true);
  native({ active: false, muted: true, speaker: false });
  await vi.waitFor(() => expect(call.getSnapshot().active).toBe(false));
  expect(source.stop).toHaveBeenCalledOnce();
  expect(control.mock.calls.at(-1)?.[0].action).toBe("stop");
  expect(new Set(control.mock.calls.map(([request]) => request.callId)).size).toBe(1);
  const count = control.mock.calls.length; audio("AAAA");
  expect(control.mock.calls).toHaveLength(count);
});

it("shows live caller words for the active call and clears them when the final transcript arrives", async () => {
  const source: CallAudioSource = { start: async () => undefined, stop: vi.fn(async () => undefined),
    mute: async () => undefined, speaker: async () => undefined };
  const control = vi.fn(async (request: VoiceCallRequest) => ({ active: request.action !== "stop", pending: false, status: "Listening…" }));
  const call = createMobileVoiceCall({ control, createAudio: () => source, stopSpeech() {} });
  await call.start("main-companion", "pocket");
  const callId = control.mock.calls[0]![0].callId;
  call.applyPartial("other-call", "Ignore me");
  expect(call.getSnapshot().partial).toBeUndefined();
  call.applyPartial(callId, "book a table");
  expect(call.getSnapshot().partial).toEqual({ text: "book a table", stable: "", tentative: "book a table" });
  call.applyPartial(callId, "book a table for four");
  expect(call.getSnapshot().partial).toEqual({ text: "book a table for four", stable: "book a table", tentative: "for four" });
  call.applyPartial(callId, "");
  expect(call.getSnapshot().partial).toBeUndefined();
});

it("shows a call the phone ended as over while its host does not answer", async () => {
  let native!: Parameters<CallAudioSource["start"]>[2];
  let refuse!: (error: Error) => void;
  const source: CallAudioSource = { start: async (_id, _frame, state) => { native = state; }, stop: vi.fn(async () => undefined), mute: async () => undefined, speaker: async () => undefined };
  const control = vi.fn((request: VoiceCallRequest) => request.action === "stop"
    ? new Promise<never>((_resolve, reject) => { refuse = reject; }) : Promise.resolve({ active: true, pending: false, status: "Listening…" }));
  const call = createMobileVoiceCall({ control, createAudio: () => source, stopSpeech() {} });
  await call.start("main-companion", "pocket");
  native({ active: false, muted: false, speaker: false });
  await vi.waitFor(() => expect(control.mock.calls.at(-1)?.[0].action).toBe("stop"));
  expect(call.getSnapshot()).toMatchObject({ active: false, pending: false });
  // A late refusal from the old call leaves the next one alone.
  await call.start("main-companion", "pocket");
  refuse(new Error("route unavailable"));
  await new Promise(resolve => setTimeout(resolve));
  expect(call.getSnapshot()).toMatchObject({ active: true, pending: false });
  expect(call.getSnapshot().error).toBeUndefined();
});

it("cancels preparation before acquiring the phone microphone", async () => {
  let finish!: (value: { active: boolean; pending: boolean; status: string }) => void;
  const preparation = new Promise<{ active: boolean; pending: boolean; status: string }>(resolve => { finish = resolve; });
  const source: CallAudioSource = { start: vi.fn(async () => undefined), stop: vi.fn(async () => undefined), mute: async () => undefined, speaker: async () => undefined };
  const control = vi.fn(async (request: VoiceCallRequest) => request.action === "start" ? preparation : { active: false, pending: false, status: "Call ended" });
  const call = createMobileVoiceCall({ control, createAudio: () => source, stopSpeech() {} });
  const start = call.start("main-companion", "omnivoice");
  const stop = call.stop();
  finish({ active: true, pending: false, status: "Listening…" });
  await Promise.all([start, stop]);
  expect(source.start).not.toHaveBeenCalled();
  expect(source.stop).toHaveBeenCalledOnce();
  expect(call.getSnapshot().active).toBe(false);
  expect(control.mock.calls.map(([request]) => request.action)).toEqual(["start", "stop"]);
});

it("calls with Pocket TTS when the host lacks the preferred OmniVoice, and keeps a preference the host can serve", async () => {
  const host = (installed: Record<string, boolean>) => vi.fn(async (model: "pocket" | "omnivoice") => ({ installed: installed[model] ?? false }));
  expect(await callVoiceModel(host({ pocket: true }), "omnivoice")).toBe("pocket");
  expect(await callVoiceModel(host({ omnivoice: true, pocket: true }), "omnivoice")).toBe("omnivoice");
  const pocketOnly = host({});
  expect(await callVoiceModel(pocketOnly, "pocket")).toBe("pocket");
  expect(pocketOnly).not.toHaveBeenCalled();
  // Neither voice ready, or an older host that cannot report: the host's own start error explains it.
  expect(await callVoiceModel(host({}), "omnivoice")).toBe("omnivoice");
  expect(await callVoiceModel(async () => { throw new Error("upgrade_required"); }, "omnivoice")).toBe("omnivoice");
});

it("coalesces waiting 250 ms audio frames up to 16,000 bytes without dropping, and still ends on stall", async () => {
  let audio!: (pcm: string) => void;
  const source: CallAudioSource = {
    start: async (_id, frame) => { audio = frame; },
    stop: vi.fn(async () => undefined), mute: async () => undefined, speaker: async () => undefined,
  };
  const resolvers: Array<() => void> = [];
  const received: Array<{ sequence: number; bytes: Uint8Array }> = [];
  const control = vi.fn(async (request: VoiceCallRequest) => {
    if (request.action === "audio") {
      received.push({ sequence: request.sequence, bytes: Uint8Array.from(atob(request.pcm), c => c.charCodeAt(0)) });
      await new Promise<void>(resolve => { resolvers.push(resolve); });
    }
    return { active: request.action !== "stop", pending: false, status: "Listening…" };
  });
  const call = createMobileVoiceCall({ control, createAudio: () => source, stopSpeech: vi.fn() });
  await call.start("main-companion", "pocket");
  const frame = (fill: number) => btoa(String.fromCharCode(...new Uint8Array(8_000).fill(fill)));

  audio(frame(1)); // Sent immediately (in flight).
  audio(frame(2)); // Queued while frame 1 is in flight.
  audio(frame(3)); // Queued; will coalesce with frame 2 (16,000 bytes total).
  audio(frame(4)); // Queued; exceeds 16,000 bytes with frames 2+3, so goes in the next request.
  expect(call.getSnapshot().active).toBe(true);
  expect(received).toHaveLength(1);
  expect(received[0].bytes.byteLength).toBe(8_000);

  resolvers.shift()!();
  await vi.waitFor(() => expect(received).toHaveLength(2));
  expect(received[1].sequence).toBe(1);
  expect(received[1].bytes.byteLength).toBe(16_000);
  expect(received[1].bytes[0]).toBe(2);
  expect(received[1].bytes[8_000]).toBe(3);

  resolvers.shift()!();
  await vi.waitFor(() => expect(received).toHaveLength(3));
  expect(received[2].sequence).toBe(2);
  expect(received[2].bytes.byteLength).toBe(8_000);
  expect(received[2].bytes[0]).toBe(4);

  // Survives a ~2 s RTT burst (8 waiting 250 ms frames) without dropping, then
  // backpressure still ends the call once waiting frames exceed the 6 s (24-frame) cap.
  for (let i = 0; i < 8; i += 1) audio(frame(10 + i));
  expect(call.getSnapshot().active).toBe(true);
  for (let i = 8; i < 25; i += 1) audio(frame(10 + i));
  resolvers.shift()!();
  await vi.waitFor(() => expect(call.getSnapshot().active).toBe(false));
  expect(call.getSnapshot().error).toBe("The connection could not keep up with call audio.");
});

type Fault = "host refusal" | "microphone denial" | "audio loss" | "host ended" | "native interruption"
  | "mute rejection" | "playback rejection" | "unconfirmed hang-up";

function callFixture(fault?: Fault) {
  const captures: Array<{ frame: Parameters<CallAudioSource["start"]>[1]; state: Parameters<CallAudioSource["start"]>[2] }> = [];
  const released: string[] = [];
  const requests: VoiceCallRequest[] = [];
  const stopSpeech = vi.fn();
  const mute = vi.fn();
  let attempt = 0;
  let hostMuted = false;
  let hostSpeaker = true;
  const call = createMobileVoiceCall({
    stopSpeech,
    createAudio() {
      const generation = ++attempt;
      let notify: Parameters<CallAudioSource["start"]>[2];
      return {
        async start(_id, frame, state) {
          if (generation === 1 && fault === "microphone denial") throw new Error("Microphone denied");
          notify = state;
          captures.push({ frame, state });
        },
        async stop() { released.push("microphone"); },
        async mute(enabled) { mute(enabled); notify({ active: true, muted: enabled, speaker: true }); },
        async speaker() {},
      };
    },
    async control(request) {
      requests.push(request);
      if (request.action === "stop") released.push("host");
      if (attempt === 1) {
        if (request.action === "start" && fault === "host refusal") throw new Error("Voice unavailable");
        if (request.action === "audio" && fault === "audio loss") throw new Error("Audio disconnected");
        if (request.action === "audio" && fault === "host ended") return { active: false, pending: false, status: "Ended" };
        if ((request.action === "mute" && fault === "mute rejection")
          || (request.action === "playback" && fault === "playback rejection")
          || (request.action === "stop" && fault === "unconfirmed hang-up")) throw new Error("No acknowledgement");
      }
      return { active: request.action !== "stop", pending: false, status: "Listening", muted: hostMuted, speaker: hostSpeaker };
    },
  });
  return { call, captures, requests, released, stopSpeech, mute,
    hostControls(muted: boolean, speaker: boolean) { hostMuted = muted; hostSpeaker = speaker; } };
}

it.each([
  ["host refusal", /Voice unavailable/],
  ["microphone denial", /Microphone denied/],
  ["audio loss", /Audio disconnected/],
  ["host ended", undefined],
  ["native interruption", /Interrupted/],
  ["mute rejection", /Mute could not be confirmed/],
  ["playback rejection", /playback could not be confirmed/],
  ["unconfirmed hang-up", /microphone is off.*15 seconds/],
] as const)("releases capture on %s and isolates the next call", async (fault, explanation) => {
  const { call, captures, requests, released, stopSpeech } = callFixture(fault);
  await call.start("chat", "pocket");
  const old = captures[0];
  if (fault === "audio loss" || fault === "host ended") old!.frame("AAAA");
  if (fault === "native interruption") old!.state({ active: false, error: "Interrupted", muted: false, speaker: true });
  if (fault === "mute rejection") await call.setMuted(true);
  if (fault === "playback rejection") await call.setPlaying(true);
  if (fault === "unconfirmed hang-up") await call.stop();
  await vi.waitFor(() => expect(call.getSnapshot()).toMatchObject({ active: false, pending: false }));
  if (explanation) expect(call.getSnapshot().error).toMatch(explanation);
  else expect(call.getSnapshot().error).toBeUndefined();
  expect(released).toEqual(["microphone", "host"]);
  expect(stopSpeech).toHaveBeenCalledTimes(2);
  expect(requests.at(-1)?.callId).toBe(requests[0]!.callId);
  if (fault === "host refusal") expect(captures).toHaveLength(0);

  await call.start("next", "omnivoice");
  const next = requests.at(-1)!;
  expect(next.callId).not.toBe(requests[0]!.callId);
  const before = requests.length;
  old?.frame("AAAA");
  old?.state({ active: false, muted: false, speaker: false });
  captures.at(-1)!.frame("AQI=");
  await vi.waitFor(() => expect(requests.slice(before)).toEqual([
    expect.objectContaining({ action: "audio", sequence: 0, pcm: "AQI=", callId: next.callId, conversationId: "next" }),
  ]));
  expect(call.getSnapshot()).toMatchObject({ active: true, pending: false });
  expect(call.getSnapshot().error).toBeUndefined();
  await call.stop();
});

it("honors host audio-off once and never unmutes the microphone from a delayed observation", async () => {
  const { call, captures, requests, hostControls, mute, stopSpeech } = callFixture();
  await call.start("chat", "pocket");
  await call.start("duplicate", "omnivoice");
  expect(captures).toHaveLength(1);
  stopSpeech.mockClear();
  hostControls(true, false);
  captures[0]!.frame("AAAA");
  await vi.waitFor(() => expect(call.getSnapshot()).toMatchObject({ muted: true, audioEnabled: false }));
  expect(mute).toHaveBeenCalledWith(true);
  expect(requests.filter(r => r.action === "mute")).toHaveLength(0); // No echo of host control.
  hostControls(false, true);
  captures[0]!.frame("AAAA");
  await vi.waitFor(() => expect(call.getSnapshot()).toMatchObject({ muted: true, audioEnabled: true }));
  expect(mute).not.toHaveBeenCalledWith(false);
  expect(stopSpeech).toHaveBeenCalledOnce();
  await call.setMuted(false);
  expect(call.getSnapshot().muted).toBe(false);
  await call.setSpeaker(false);
  expect(call.getSnapshot().speaker).toBe(false);
  await Promise.all([call.stop(), call.stop()]);
  expect(requests.filter(r => r.action === "stop")).toHaveLength(1);
});

it("orders playback notifications even when a short clip finishes before acknowledgement", async () => {
  const sent: boolean[] = [];
  let release!: () => void;
  const ack = new Promise<void>(resolve => { release = resolve; });
  const call = createMobileVoiceCall({
    createAudio: () => ({ start: async () => {}, stop: async () => {}, mute: async () => {}, speaker: async () => {} }),
    stopSpeech: vi.fn(),
    control: async request => {
      if (request.action === "playback") {
        sent.push(request.enabled);
        if (request.enabled) await ack;
      }
      return { active: request.action !== "stop", status: "Listening", pending: false };
    },
  });
  await call.start("assistant-companion", "pocket");
  const start = call.setPlaying(true);
  const end = call.setPlaying(false);
  expect(sent).toEqual([true]);
  release();
  await Promise.all([start, end]);
  expect(sent).toEqual([true, false]);
  await call.stop();
});

it("follows the host's floor and sends back what was heard without ending the call", async () => {
  let frame!: (pcm: string) => void;
  const floors = ["duck", "pause", "play", "play", "stop"] as const;
  const requests: VoiceCallRequest[] = [];
  const onFloor = vi.fn();
  const call = createMobileVoiceCall({
    createAudio: () => ({ start: async (_id, audio) => { frame = audio; }, stop: async () => {}, mute: async () => {}, speaker: async () => {} }),
    stopSpeech: vi.fn(), onFloor,
    control: async request => {
      requests.push(request);
      return { active: request.action !== "stop", status: "Listening", pending: false,
        floor: request.action === "audio" ? floors[request.sequence] : "play" };
    },
  });
  await call.start("assistant-companion", "pocket");
  await call.setPlaying(true, { text: "A sentence." });
  for (let i = 0; i < floors.length; i++) {
    frame("AAAA");
    await vi.waitFor(() => expect(requests.filter(r => r.action === "audio")).toHaveLength(i + 1));
    await new Promise(resolve => setTimeout(resolve, 0));
  }
  expect(onFloor.mock.calls.flat()).toEqual(["duck", "pause", "play", "stop"]);
  await call.setPlaying(false, { heard: "A" });
  expect(requests.filter(r => r.action === "playback")).toEqual([
    expect.objectContaining({ enabled: true, text: "A sentence." }), expect.objectContaining({ enabled: false, heard: "A" }),
  ]);
  expect(call.getSnapshot().active).toBe(true);
  await call.stop();
});

it("hang-up during a reply render stops the reply and sends no playback state after the hang-up", async () => {
  const source: CallAudioSource = { start: async () => undefined, stop: vi.fn(async () => undefined), mute: async () => undefined, speaker: async () => undefined };
  const control = vi.fn(async (request: VoiceCallRequest) => ({ active: request.action !== "stop", pending: false, status: "Listening…", muted: false }));
  const stopSpeech = vi.fn();
  const call = createMobileVoiceCall({ control, createAudio: () => source, stopSpeech });
  await call.start("main-companion", "pocket");
  const rendering = call.setPlaying(true);
  const hangUp = call.stop();
  await Promise.all([rendering, hangUp]);
  await call.setPlaying(false);
  expect(stopSpeech).toHaveBeenCalled();
  const actions = control.mock.calls.map(([request]) => request.action);
  expect(actions.at(-1)).toBe("stop");
  expect(actions.slice(actions.indexOf("stop") + 1)).toEqual([]);
  expect(call.getSnapshot().active).toBe(false);
});

it("an audio frame from a hung-up call never reaches a redialed call", async () => {
  const frames: Array<(pcm: string) => void> = [];
  const createAudio = (): CallAudioSource => ({
    start: async (_id, frame) => { frames.push(frame); },
    stop: vi.fn(async () => undefined), mute: async () => undefined, speaker: async () => undefined,
  });
  const control = vi.fn(async (request: VoiceCallRequest) => ({ active: request.action !== "stop", pending: false, status: "Listening…", muted: false }));
  const call = createMobileVoiceCall({ control, createAudio, stopSpeech: vi.fn() });
  await call.start("main-companion", "pocket");
  const firstCallId = control.mock.calls[0]![0].callId;
  await call.stop();
  await call.start("main-companion", "pocket");
  frames[0]!("AAAA"); // delayed capture callback from the hung-up call
  frames[1]!("BBBB");
  await vi.waitFor(() => expect(control.mock.calls.filter(([request]) => request.action === "audio")).toHaveLength(1));
  const audio = control.mock.calls.filter(([request]) => request.action === "audio").map(([request]) => request);
  expect(audio[0]).toMatchObject({ pcm: "BBBB", sequence: 0 });
  expect(audio.every(request => request.callId !== firstCallId)).toBe(true);
});
