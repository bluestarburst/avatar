import { callSpeechChunks, CALL_SPEECH_MAX_CHUNK_BYTES, CALL_SPEECH_SAMPLE_RATE, createCallMicrophone, type CallFloor, type CallSpeechQueue, type VoiceCallRequest, type VoiceCallState } from "@assistant/core/conversation";
import type { CallPhrase } from "./nativeCallSpeech.js";

type Link = { send: WritableStream<Uint8Array>; recv: ReadableStream<Uint8Array> };
type Control = (request: VoiceCallRequest) => Promise<VoiceCallState>;

/** Host to phone: a length, one of these bytes, then 24 kHz mono PCM16 for `pcm`. */
export const CALL_FRAME = { pcm: 1, end: 2, play: 3, duck: 4, pause: 5, clear: 6 } as const;
const PCM_BYTES_PER_MS = CALL_SPEECH_SAMPLE_RATE * 2 / 1000;

// One ordered, protected user-device stream per signed start. No durable queue.
// The phone sends length-prefixed JSON. A zero length from the host accepts it.
export class NativeCallStream {
  private readonly reader;
  private readonly writer;
  private readonly lifetime = new AbortController();
  private readonly microphone;
  private writing = Promise.resolve();
  private controls = Promise.resolve();
  private held?: { until: Promise<void>; release(): void };
  private holdTimer?: ReturnType<typeof setInterval>;
  private deadline?: ReturnType<typeof setTimeout>;
  private accepted = false;
  private floor: CallFloor = "play";
  private clip?: { phrase: CallPhrase; bytes: number; complete: boolean; started: boolean; playedMs: number; since?: number; done(): void };
  /** The caller took the floor: drop the rest of the reply. */
  onInterrupted?: () => void;
  get signal() { return this.lifetime.signal; }

  constructor(link: Link, private readonly identity: {callId: string; conversationId: string},
    private readonly control: Control, private readonly authorize: () => Promise<void>) {
    this.reader = link.recv.getReader();
    this.writer = link.send.getWriter();
    this.microphone = createCallMicrophone({
      send: (sequence, pcm) => this.enqueue({ ...this.identity, action: "audio", pcm, sequence }).then(() => !this.signal.aborted),
      fail: () => this.close(),
    });
  }

  close() {
    if (this.signal.aborted) return;
    this.lifetime.abort();
    clearInterval(this.holdTimer);
    clearTimeout(this.deadline);
    this.held?.release();
    this.clip?.done();
    void this.microphone.stop();
    void this.reader.cancel().catch(() => {});
    void this.writer.abort().catch(() => {});
  }

  private arm(ms: number) {
    clearTimeout(this.deadline);
    this.deadline = setTimeout(() => this.close(), ms);
  }

  /** Resolves true once the frame was handed to the connection. */
  private write(kind: number | undefined, data: Uint8Array = new Uint8Array(), signal = this.signal): Promise<boolean> {
    const job = this.writing.then(async () => {
      // A held phone may be suspended. Its reply waits here and plays on return.
      if (this.held) await this.held.until;
      if (signal.aborted || this.signal.aborted) return false;
      if (kind === CALL_FRAME.pcm) await this.authorize();
      if (signal.aborted || this.signal.aborted) return false;
      const size = kind === undefined ? 0 : 1 + data.length;
      const frame = new Uint8Array(4 + size);
      new DataView(frame.buffer).setUint32(0, size);
      if (kind !== undefined) { frame[4] = kind; frame.set(data, 5); }
      await this.writer.write(frame);
      return true;
    });
    this.writing = job.then(() => {}, () => this.close());
    return job.catch(() => false);
  }

  /** Plays one phrase as its audio arrives. Settles when the phone has finished with it. */
  async play(phrase: CallPhrase, queue: CallSpeechQueue, interrupted: AbortSignal): Promise<void> {
    const signal = AbortSignal.any([this.signal, interrupted]);
    if (signal.aborted) return;
    let sent = false;
    let done!: () => void;
    const finished = new Promise<void>(resolve => { done = resolve; });
    const clip: NonNullable<typeof this.clip> = { phrase, bytes: 0, complete: false, started: false, playedMs: 0, done };
    this.clip = clip;
    // The phone starts with 200 ms in hand and bounds its queue by frames, so
    // the voice's smaller pieces are joined into whole 200 ms frames.
    let rest: Uint8Array = new Uint8Array();
    const append = (pcm: Uint8Array, last = false) => {
      clip.bytes += pcm.length;
      const joined = new Uint8Array(rest.length + pcm.length);
      joined.set(rest); joined.set(pcm, rest.length);
      const whole = last ? joined.length : joined.length - joined.length % CALL_SPEECH_MAX_CHUNK_BYTES;
      rest = joined.slice(whole);
      if (whole) for (const chunk of callSpeechChunks(joined.subarray(0, whole))) {
        void this.write(CALL_FRAME.pcm, chunk, signal).then(written => { sent ||= written; });
      }
    };
    try {
      await queue.drain({ append: pcm => append(pcm), finish() {}, async wav(bytes) { append(wavPcm(bytes)); } }, signal);
      clip.complete = true;
    } catch (error) {
      // One failed phrase must not silence the rest of the reply.
      if (!signal.aborted) console.warn("[Assistant][voice-call]", "phrase", error);
    }
    // After an interruption the phone was already told to clear this phrase.
    append(new Uint8Array(), true);
    if (!signal.aborted) sent = await this.write(CALL_FRAME.end, undefined, signal) || sent;
    await this.writing;
    if (sent && !this.signal.aborted) await finished;
    if (this.clip === clip) this.clip = undefined;
  }

  private enqueue(request: VoiceCallRequest): Promise<void> {
    const task = this.controls.then(async () => {
      await this.authorize();
      if (this.signal.aborted) return;
      const state = await this.control(request);
      if (!state.active) throw new Error("Call ended");
      this.follow(state.floor);
    });
    this.controls = task.catch(() => this.close());
    return task;
  }

  /** What the phone's speaker does while Hermes decides who has the floor. */
  private follow(floor: CallFloor = this.floor) {
    if (this.signal.aborted || floor === this.floor) return;
    this.floor = floor;
    if (floor !== "stop") {
      this.clock(floor !== "pause" && !this.held);
      void this.write(CALL_FRAME[floor]);
      return;
    }
    const heard = this.heard();
    this.onInterrupted?.();
    void this.write(CALL_FRAME.clear);
    void this.enqueue({ ...this.identity, action: "playback", enabled: false, ...(heard ? { heard } : {}) }).catch(() => {});
  }

  private clock(running: boolean) {
    const clip = this.clip;
    if (!clip?.started) return;
    if (clip.since !== undefined) clip.playedMs += Date.now() - clip.since;
    clip.since = running ? Date.now() : undefined;
  }

  /** The reply up to where the caller cut in, in whole words. */
  private heard(): string | undefined {
    const clip = this.clip;
    if (!clip?.started) return undefined;
    this.clock(false);
    const { lead, text } = clip.phrase;
    // Until the phrase is complete its length is unknown: allow 60 ms a character.
    const total = Math.max(clip.bytes / PCM_BYTES_PER_MS, clip.complete ? 1 : text.length * 60);
    let end = Math.round(text.length * Math.min(1, clip.playedMs / total));
    while (end > 0 && end < text.length && !/\s/u.test(text[end]!)) end--;
    return ((lead + text.slice(0, end)).trim() || text.split(/\s+/u, 1)[0]!).slice(-8000);
  }

  private hold(enabled: boolean) {
    if (enabled === Boolean(this.held)) return;
    clearInterval(this.holdTimer);
    if (!enabled) {
      this.held?.release();
      this.held = undefined;
      this.clock(this.floor !== "pause");
      return;
    }
    let release!: () => void;
    const until = new Promise<void>(resolve => { release = resolve; });
    this.held = { until, release };
    this.clock(false);
    this.arm(10 * 60_000);
    // iOS may suspend a held CallKit process. Only silence maintains the
    // existing Hermes microphone lease. Never queue or retransmit speech.
    this.holdTimer = setInterval(() => this.microphone.push(btoa("\0".repeat(3200))), 5000);
  }

  private async receive(packet: Uint8Array) {
    const frame = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(packet));
    if (!this.accepted) {
      if (frame.callId !== this.identity.callId || frame.action !== "attach") throw new Error("Unknown call");
      await this.authorize();
      this.accepted = true;
      void this.write(undefined);
    } else if (frame.action === "audio" && typeof frame.pcm === "string" && /^[a-zA-Z0-9+/]{4267}=$/.test(frame.pcm)) {
      if (!this.held) this.microphone.push(frame.pcm);
    } else if (frame.action === "mute" && typeof frame.enabled === "boolean") {
      await this.enqueue({ ...this.identity, action: "mute", enabled: frame.enabled });
    } else if (frame.action === "playback" && typeof frame.enabled === "boolean") {
      const clip = this.clip;
      if (clip && frame.enabled) { clip.started = true; this.clock(this.floor !== "pause" && !this.held); }
      // The phrase tells Hermes what its own echo would say.
      await this.enqueue({ ...this.identity, action: "playback", enabled: frame.enabled,
        ...(clip && frame.enabled ? { text: clip.phrase.text } : {}) });
      if (!frame.enabled) clip?.done();
    } else if (frame.action === "hold" && typeof frame.enabled === "boolean") {
      this.hold(frame.enabled);
    } else if (frame.action === "stop") { this.close(); return; }
    else throw new Error("Invalid call packet");
    if (!this.held) this.arm(15_000);
  }

  async run() {
    this.arm(10_000);
    let buffer = new Uint8Array(0);
    try {
      while (!this.signal.aborted) {
        const {done, value} = await this.reader.read();
        if (done) break;
        const joined = new Uint8Array(buffer.length + value.length);
        joined.set(buffer); joined.set(value, buffer.length);
        buffer = joined;
        while (buffer.length >= 4 && !this.signal.aborted) {
          const n = new DataView(buffer.buffer, buffer.byteOffset).getUint32(0);
          if (!n || n > 8192) throw new Error("Invalid call frame length");
          if (buffer.length < 4 + n) break;
          await this.receive(buffer.subarray(4, 4 + n));
          buffer = buffer.subarray(4 + n);
        }
      }
    } finally { this.close(); }
  }
}

/** The samples of a voice that cannot stream. Both Avatar voices write 24 kHz mono PCM16. */
function wavPcm(bytes: Uint8Array): Uint8Array {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (at: number) => String.fromCharCode(...bytes.subarray(at, at + 4));
  if (bytes.length < 44 || tag(0) !== "RIFF" || tag(8) !== "WAVE") throw new Error("Invalid reply audio");
  let valid = false;
  for (let at = 12; at + 8 <= bytes.length;) {
    const size = view.getUint32(at + 4, true);
    if (tag(at) === "fmt ") {
      valid = view.getUint16(at + 10, true) === 1 && view.getUint32(at + 12, true) === CALL_SPEECH_SAMPLE_RATE
        && view.getUint16(at + 22, true) === 16;
    } else if (tag(at) === "data" && valid) {
      const end = Math.min(bytes.length, at + 8 + size);
      return bytes.slice(at + 8, end - (end - at) % 2);
    }
    at += 8 + size + size % 2;
  }
  throw new Error("Unsupported reply audio");
}
