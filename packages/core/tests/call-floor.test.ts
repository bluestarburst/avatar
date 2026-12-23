import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LocalTtsEngine } from "../src/speech/localTts.js";
import { ResponseSpeech } from "../src/speech/responseSpeech.js";
import { createCallMicrophone } from "../src/conversation/callMicrophone.js";
import type { CanonicalConversationMessage } from "../src/conversation/workspaceProtocol.js";

/** Web Audio's clock: it stops while suspended, and clips end on it. */
class ClockContext {
  static last: ClockContext;
  state = "running"; currentTime = 0; destination = {};
  gains: { value: number; cancelScheduledValues(): void; setValueAtTime(): void; linearRampToValueAtTime(value: number): void }[] = [];
  private clips: { end: number; ended(): void }[] = [];
  private readonly timer = setInterval(() => {
    if (this.state !== "running") return;
    this.currentTime += 0.01;
    for (const clip of this.clips.splice(0)) if (clip.end <= this.currentTime) clip.ended(); else this.clips.push(clip);
  }, 10);
  constructor() { ClockContext.last = this; }
  async resume() { this.state = "running"; }
  async suspend() { this.state = "suspended"; }
  async close() { this.state = "closed"; clearInterval(this.timer); }
  createGain() {
    const gain = { value: 1, cancelScheduledValues() {}, setValueAtTime() {}, linearRampToValueAtTime(value: number) { gain.value = value; } };
    this.gains.push(gain);
    return { gain, connect() {} };
  }
  createBuffer(_channels: number, length: number, rate: number) {
    const data = new Float32Array(length);
    return { duration: length / rate, getChannelData: () => data };
  }
  createBufferSource() {
    const clips = this.clips;
    return Object.assign(new EventTarget(), {
      buffer: undefined as { duration: number } | undefined, connect() {}, stop() {},
      start(this: EventTarget & { buffer: { duration: number } }, at = 0) { clips.push({ end: at + this.buffer.duration, ended: () => this.dispatchEvent(new Event("ended")) }); },
    });
  }
}

beforeEach(() => { vi.useFakeTimers(); vi.stubGlobal("AudioContext", ClockContext); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

const second = () => {
  const bytes = new Uint8Array(48_000);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < bytes.length; i += 2) view.setInt16(i, 2000, true);
  return bytes;
};

it("quiets, holds and resumes a reply on the same word, however long it is held", async () => {
  const engine = new LocalTtsEngine();
  let done = false;
  const work = engine.playStreamed(async (_signal, player) => { player.append(second()); player.append(second()); player.finish(); }).then(() => { done = true; });
  await vi.advanceTimersByTimeAsync(500);
  const context = ClockContext.last;
  expect(engine.heardFraction(30)).toBeCloseTo(0.25, 1);
  engine.setFloor("duck");
  expect(context.gains[0]!.value).toBeCloseTo(0.2);
  expect(context.state).toBe("running");
  engine.setFloor("pause");
  await vi.advanceTimersByTimeAsync(100);
  expect(context.state).toBe("suspended");
  const held = engine.heardFraction(30);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(engine.heardFraction(30)).toBe(held);
  expect(done).toBe(false); // Held is not stalled.
  engine.setFloor("play");
  await vi.advanceTimersByTimeAsync(0);
  expect(context.gains[0]!.value).toBe(1);
  await vi.advanceTimersByTimeAsync(1_600);
  expect(done).toBe(true);
  await work;
});

it("starts the next clause held when the caller began talking between clauses", async () => {
  const engine = new LocalTtsEngine();
  engine.setFloor("pause");
  const work = engine.playStreamed(async (_signal, player) => { player.append(second()); player.finish(); });
  await vi.advanceTimersByTimeAsync(3_000);
  expect(ClockContext.last.state).toBe("suspended");
  expect(engine.heardFraction(15)).toBeLessThan(0.2);
  engine.setFloor("play");
  await vi.advanceTimersByTimeAsync(1_100);
  await work;
});

it("does not count a clause as heard just because only its beginning has arrived", async () => {
  const engine = new LocalTtsEngine();
  let finish!: () => void;
  const work = engine.playStreamed(async (_signal, player) => {
    player.append(second());
    await new Promise<void>(resolve => { finish = () => { player.finish(); resolve(); }; });
  });
  await vi.advanceTimersByTimeAsync(1_050);
  expect(engine.heardFraction(60)).toBeCloseTo(0.25, 1); // 60 characters is about four seconds.
  finish();
  await vi.advanceTimersByTimeAsync(50);
  await work;
});

it("reports the exact reply text that was played, in whole words", async () => {
  vi.setSystemTime(new Date("2026-12-23T12:00:00Z"));
  const release: (() => void)[] = [];
  const replies = new ResponseSpeech(() => new Promise<void>(resolve => { release.push(resolve); }));
  const message: CanonicalConversationMessage = { messageId: "m", conversationId: "c", messageOrdinal: "1", role: "assistant",
    authorDeviceId: null, commandId: null, runId: "r", status: "final", finishReason: "stop", parts: [],
    text: "**First** sentence. The second one is longer.", createdAt: "2026-12-23T12:00:01Z", finalizedAt: "2026-12-23T12:00:02Z" };
  expect(replies.heard(1)).toBeUndefined();
  replies.observe([message], true);
  await vi.advanceTimersByTimeAsync(0);
  expect(replies.heard(0)).toBe("**First**"); // Cut short on its first word, not unspoken.
  release.shift()!();
  await vi.advanceTimersByTimeAsync(0);
  expect(replies.heard(0)).toBe("**First** sentence.");
  expect(replies.heard(0.5)).toBe("**First** sentence. The second");
  expect(replies.heard(1)).toBe(message.text);
  replies.stop();
  expect(replies.heard(1)).toBeUndefined();
});

it("stops sending microphone audio as soon as the host says the call is over", async () => {
  const send = vi.fn(async () => false), fail = vi.fn();
  const microphone = createCallMicrophone({ send, fail });
  microphone.push("AAAA"); microphone.push("AAAA");
  await vi.advanceTimersByTimeAsync(0);
  microphone.push("AAAA");
  await microphone.stop();
  expect(send).toHaveBeenCalledOnce();
  expect(fail.mock.calls).toEqual([[undefined]]);
});
