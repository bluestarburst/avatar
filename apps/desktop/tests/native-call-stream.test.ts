import { CallSpeechQueue, type CallFloor, type VoiceCallRequest } from "@assistant/core/conversation";
import { expect, it, vi } from "vitest";
import { CALL_FRAME, NativeCallStream } from "../src/nativeCallStream.js";

const MIC = btoa("x".repeat(3200));
const phrase = { text: "Paris is lovely in spring.", lead: "Well then. " };

function link() {
  const inbound = new TransformStream<Uint8Array, Uint8Array>();
  const phone = inbound.writable.getWriter();
  /** Kind of every frame the phone was sent; `accepted` for the empty one. */
  const kinds: (string | undefined)[] = [];
  const names = Object.fromEntries(Object.entries(CALL_FRAME).map(([name, kind]) => [kind, name]));
  const audio: number[] = [];
  const send = new WritableStream<Uint8Array>({ write: data => {
    kinds.push(data.length === 4 ? "accepted" : names[data[4]!]);
    if (data[4] === CALL_FRAME.pcm) audio.push(data.length - 5);
  } });
  const id = { callId: crypto.randomUUID(), conversationId: "assistant-companion" };
  const controls: VoiceCallRequest[] = [];
  const host = { authorized: true, floor: "play" as CallFloor, gate: Promise.resolve() };
  const stream = new NativeCallStream({ recv: inbound.readable, send }, id, async request => {
    controls.push(request);
    await host.gate;
    if (request.action === "playback" && !request.enabled) host.floor = "play";
    return { active: true, pending: false, status: "Listening", floor: host.floor };
  }, async () => { if (!host.authorized) throw new Error("revoked"); });
  const done = stream.run();
  async function push(frame: object) {
    const payload = new TextEncoder().encode(JSON.stringify(frame));
    const header = new Uint8Array(4);
    new DataView(header.buffer).setUint32(0, payload.length);
    await phone.write(header.slice(0, 2));
    await phone.write(new Uint8Array([...header.slice(2), ...payload]));
  }
  return { done, push, stream, id, controls, kinds, audio, host };
}

it("plays a phrase while its audio is still arriving and finishes when the phone does", async () => {
  const { push, done, id, controls, stream, kinds, audio } = link();
  await push({ action: "attach", callId: id.callId });
  const clip = new CallSpeechQueue();
  let settled = false;
  const played = stream.play(phrase, clip, new AbortController().signal).then(() => { settled = true; });
  for (let i = 0; i < 6; i++) clip.append(new Uint8Array(2_000));
  await vi.waitFor(() => expect(audio).toEqual([9_600]));
  expect(kinds).not.toContain("end");
  await push({ action: "playback", enabled: true });
  clip.complete();
  await vi.waitFor(() => expect(kinds.at(-1)).toBe("end"));
  expect(audio).toEqual([9_600, 2_400]);
  expect(settled).toBe(false);
  await push({ action: "playback", enabled: false });
  await played;
  expect(controls).toEqual([
    { ...id, action: "playback", enabled: true, text: phrase.text },
    { ...id, action: "playback", enabled: false },
  ]);
  await push({ action: "stop" });
  await done;
});

it("sends microphone frames that waited for Hermes together, in order", async () => {
  const { push, done, id, controls, host, stream } = link();
  let open!: () => void;
  host.gate = new Promise(resolve => { open = resolve; });
  await push({ action: "attach", callId: id.callId });
  for (let i = 0; i < 6; i++) await push({ action: "audio", pcm: MIC });
  open();
  await vi.waitFor(() => expect(controls).toHaveLength(2));
  expect(controls.map(request => request.action === "audio" && [request.sequence, atob(request.pcm).length]))
    .toEqual([[0, 3_200], [1, 16_000]]);
  stream.close();
  await done;
});

it("clears the phone and reports what was heard when the caller cuts in", async () => {
  const { push, done, id, controls, stream, kinds, host } = link();
  const interrupted = new AbortController();
  stream.onInterrupted = () => interrupted.abort();
  await push({ action: "attach", callId: id.callId });
  const clip = new CallSpeechQueue();
  const played = stream.play(phrase, clip, interrupted.signal);
  clip.append(new Uint8Array(9_600));
  await vi.waitFor(() => expect(kinds.at(-1)).toBe("pcm"));
  await push({ action: "playback", enabled: true });
  host.floor = "duck";
  await push({ action: "audio", pcm: MIC });
  await vi.waitFor(() => expect(kinds.at(-1)).toBe("duck"));
  host.floor = "stop";
  await push({ action: "audio", pcm: MIC });
  await vi.waitFor(() => expect(kinds).toContain("clear"));
  clip.append(new Uint8Array(9_600));
  await push({ action: "playback", enabled: false });
  await played;
  expect(controls).toContainEqual({ ...id, action: "playback", enabled: false, heard: expect.stringMatching(/^Well then\./) });
  expect(kinds.slice(kinds.indexOf("clear"))).not.toContain("pcm");
  await push({ action: "stop" });
  await done;
});

it("rejects a retired pairing before sending the next microphone frame to Hermes", async () => {
  const { push, done, id, controls, kinds, host, stream } = link();
  await push({ action: "attach", callId: id.callId });
  await vi.waitFor(() => expect(kinds).toEqual(["accepted"]));
  host.authorized = false;
  await push({ action: "audio", pcm: MIC });
  await done;
  expect(stream.signal.aborted).toBe(true);
  expect(controls).toHaveLength(0);
});

it("keeps a held call's lease with silence and saves its reply for the return", async () => {
  vi.useFakeTimers();
  const { push, done, id, controls, stream, kinds } = link();
  try {
    await push({ action: "attach", callId: id.callId });
    await push({ action: "hold", enabled: true });
    await push({ action: "audio", pcm: MIC });
    const clip = new CallSpeechQueue();
    const played = stream.play(phrase, clip, new AbortController().signal);
    clip.append(new Uint8Array(9_600));
    await vi.advanceTimersByTimeAsync(5000);
    expect(controls).toEqual([{ ...id, action: "audio", sequence: 0, pcm: btoa("\0".repeat(3200)) }]);
    expect(kinds).toEqual(["accepted"]);
    await push({ action: "hold", enabled: false });
    await vi.advanceTimersByTimeAsync(5000);
    expect(controls).toHaveLength(1);
    expect(kinds).toEqual(["accepted", "pcm"]);
    await push({ action: "stop" });
    await Promise.all([done, played]);
  } finally {
    stream.close();
    vi.useRealTimers();
  }
});
