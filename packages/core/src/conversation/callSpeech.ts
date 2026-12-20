import { z } from "zod";
import type { ChannelDescriptor } from "openrtc/runtime";

/** In-call Pocket audio. OpenRTC carries the frames; this is only the product envelope. */
export const CALL_SPEECH_CHANNEL_DESCRIPTOR: ChannelDescriptor = {
  id: "assistant_call_speech", kind: "conversation", ownership: "shared", peerModel: "device-first",
  routing: "stream-envelope", readiness: "settled-peer", promotionPolicy: "eligible",
  signalingPolicy: "hosted", description: "Ephemeral in-call Pocket PCM",
};

export const CALL_SPEECH_SAMPLE_RATE = 24_000;
export const CALL_SPEECH_CHANNELS = 1;
/** 200 ms of int16 mono at 24 kHz. Larger Hermes chunks are split before they are sent. */
export const CALL_SPEECH_MAX_CHUNK_BYTES = 9_600;
/** Unacked frames. The sender waits for a receipt before exceeding this. */
export const CALL_SPEECH_CREDIT = 4;
/** One clause, with headroom past Hermes' 800-character speech cap. */
export const CALL_SPEECH_MAX_BYTES = 2_000_000;
export const CALL_SPEECH_MAX_FRAME_BYTES = 24 * 1024;

const id = z.string().trim().min(1).max(128);
const identity = {
  callId: z.string().uuid(),
  requestId: id,
  messageId: id,
  sequence: z.number().int().min(0).max(100_000),
};
const speechRange = z.object({
  start: z.number().int().min(0).max(20_000),
  end: z.number().int().min(1).max(20_000),
}).strict();

export const callSpeechFrameSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("start"),
    ...identity,
    conversationId: id,
    accountId: id,
    hostEpoch: z.string().min(1).max(128),
    textDigest: z.string().regex(/^[a-f0-9]{64}$/u),
    range: speechRange.optional(),
    sampleRate: z.literal(CALL_SPEECH_SAMPLE_RATE),
    channels: z.literal(CALL_SPEECH_CHANNELS),
  }).strict(),
  z.object({
    type: z.literal("pcm"),
    ...identity,
    pcm: z.string().regex(/^[A-Za-z0-9+/]+={0,2}$/u).min(4).max(13_000),
  }).strict(),
  z.object({ type: z.literal("end"), ...identity }).strict(),
  z.object({
    type: z.literal("error"),
    ...identity,
    message: z.string().min(1).max(160),
  }).strict(),
]);
export type CallSpeechFrame = z.infer<typeof callSpeechFrameSchema>;

export function callSpeechChunks(pcm: Uint8Array): Uint8Array[] {
  if (pcm.byteLength < 2 || pcm.byteLength % 2 !== 0) throw new Error("Call speech audio is not 16-bit.");
  const chunks: Uint8Array[] = [];
  for (let offset = 0; offset < pcm.byteLength; offset += CALL_SPEECH_MAX_CHUNK_BYTES) {
    chunks.push(pcm.subarray(offset, Math.min(pcm.byteLength, offset + CALL_SPEECH_MAX_CHUNK_BYTES)));
  }
  return chunks;
}

export function encodeCallSpeechPcm(bytes: Uint8Array): string {
  if (bytes.byteLength < 2 || bytes.byteLength > CALL_SPEECH_MAX_CHUNK_BYTES || bytes.byteLength % 2 !== 0) {
    throw new Error("Call speech chunk is the wrong size.");
  }
  let binary = "";
  for (let index = 0; index < bytes.byteLength; index += 1) binary += String.fromCharCode(bytes[index]!);
  return btoa(binary);
}

export function decodeCallSpeechPcm(pcm: string): Uint8Array {
  const bytes = Uint8Array.from(atob(pcm), character => character.charCodeAt(0));
  if (bytes.byteLength < 2 || bytes.byteLength > CALL_SPEECH_MAX_CHUNK_BYTES || bytes.byteLength % 2 !== 0) {
    throw new Error("Call speech chunk is the wrong size.");
  }
  return bytes;
}

/** Holds a prefetched clause until the phone's player drains it, in arrival order. */
export class CallSpeechQueue {
  private readonly chunks: Uint8Array[] = [];
  private wavBytes?: Uint8Array;
  private done = false;
  private error?: Error;
  private notify: () => void = () => {};

  append(pcm: Uint8Array): void {
    if (this.wavBytes) throw new Error("Speech arrived twice.");
    this.chunks.push(pcm.slice());
    this.notify();
  }

  async wav(bytes: Uint8Array): Promise<void> {
    if (this.chunks.length) throw new Error("Speech arrived twice.");
    this.wavBytes = bytes;
    this.done = true;
    this.notify();
  }

  complete(): void {
    this.done = true;
    this.notify();
  }

  fail(error: Error): void {
    this.error = error;
    this.done = true;
    this.notify();
  }

  async drain(player: {
    append(pcm: Uint8Array): void;
    finish(): void;
    wav(bytes: Uint8Array): Promise<void>;
  }, signal: AbortSignal): Promise<void> {
    let cursor = 0;
    while (!signal.aborted) {
      if (this.error) throw this.error;
      if (cursor < this.chunks.length) {
        player.append(this.chunks[cursor]!);
        cursor += 1;
        continue;
      }
      if (this.wavBytes) {
        await player.wav(this.wavBytes);
        return;
      }
      if (this.done) {
        player.finish();
        return;
      }
      await new Promise<void>(resolve => {
        this.notify = resolve;
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
    }
    throw new DOMException("Speech cancelled.", "AbortError");
  }
}

export function encodeCallSpeechFrame(frame: CallSpeechFrame): Uint8Array {
  const parsed = callSpeechFrameSchema.parse(frame);
  if (parsed.type === "pcm") decodeCallSpeechPcm(parsed.pcm);
  const bytes = new TextEncoder().encode(JSON.stringify(parsed));
  if (bytes.byteLength > CALL_SPEECH_MAX_FRAME_BYTES) throw new Error("Call speech frame exceeds the stream limit.");
  return bytes;
}

export function decodeCallSpeechFrame(bytes: Uint8Array): CallSpeechFrame {
  if (bytes.byteLength === 0 || bytes.byteLength > CALL_SPEECH_MAX_FRAME_BYTES) throw new Error("Invalid call speech frame size.");
  let value: unknown;
  try { value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { throw new Error("Invalid call speech frame encoding."); }
  const frame = callSpeechFrameSchema.parse(value);
  if (frame.type === "pcm") decodeCallSpeechPcm(frame.pcm);
  return frame;
}
