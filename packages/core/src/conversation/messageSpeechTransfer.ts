import { z } from "zod";
import type { ChannelDescriptor } from "openrtc/runtime";
import type { FileTransferHeader, ReceiveSink } from "openrtc-file-transfer";
import { parseAssistantTransferMetadata } from "./transferMetadata.js";
import { messageSpeechRequestSchema, messageSpeechAudioSchema, conversationWorkspaceValueDigest,
  type MessageSpeechRequest, type MessageSpeechAudio, type MessageSpeechDelivery } from "./workspaceProtocol.js";
import { CALL_SPEECH_MAX_BYTES, callSpeechFrameSchema, decodeCallSpeechPcm, type CallSpeechFrame } from "./callSpeech.js";

export const MESSAGE_SPEECH_CHANNEL_DESCRIPTOR: ChannelDescriptor = {
  id: "assistant_message_speech", kind: "file", ownership: "shared", peerModel: "device-first",
  routing: "stream-envelope", readiness: "settled-peer", promotionPolicy: "eligible",
  signalingPolicy: "hosted", description: "Requested Assistant speech audio",
};
export const messageSpeechBindingSchema = messageSpeechRequestSchema.extend({
  hostEpoch: z.string().min(1).max(128), audio: messageSpeechAudioSchema,
}).strict();
export type MessageSpeechBinding = z.infer<typeof messageSpeechBindingSchema>;
export function messageSpeechMetadata(input: MessageSpeechBinding): Record<string, string> {
  const { audio: _audio, speed, range, ...binding } = messageSpeechBindingSchema.parse(input);
  return { ...binding, speed: String(speed), ...(range ? { range: JSON.stringify(range) } : {}) };
}
export function messageSpeechFromHeader(header: FileTransferHeader): MessageSpeechBinding {
  const metadata = parseAssistantTransferMetadata(z.object({ requestId: z.string(), conversationId: z.string(), messageId: z.string(),
    textDigest: z.string(), model: z.string(), speed: z.string(),
    hostEpoch: z.string(), range: z.string().optional(), callId: z.string().uuid().optional() }).strict(), header.metadata);
  const binding = messageSpeechBindingSchema.parse({ ...metadata, speed: Number(metadata.speed), ...(metadata.range ? { range: JSON.parse(metadata.range) } : {}),
    audio: { assetId: header.sha256, byteLength: header.size, mimeType: header.mimeType } });
  if (header.name !== binding.audio.assetId || header.transferId !== binding.requestId || (header.offset ?? 0) !== 0) {
    throw new Error("Speech transfer does not match its request.");
  }
  return binding;
}
export async function speechDigest(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
    (byte) => byte.toString(16).padStart(2, "0")).join("");
}
/** Bound decoded memory and reject malformed/overlong WAVs before browser decoding. */
export async function validateMessageSpeech(audio: MessageSpeechAudio, bytes: Uint8Array<ArrayBuffer>): Promise<void> {
  messageSpeechAudioSchema.parse(audio);
  if (bytes.length !== audio.byteLength || await speechDigest(bytes) !== audio.assetId) throw new Error("Speech integrity check failed.");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (offset: number) => String.fromCharCode(...bytes.subarray(offset, offset + 4));
  if (tag(0) !== "RIFF" || tag(8) !== "WAVE" || view.getUint32(4, true) + 8 !== bytes.length) throw new Error("Unsupported speech audio.");
  let frameBytes = 0, sampleRate = 0, dataLength = 0, formatSeen = false, dataSeen = false;
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const length = view.getUint32(offset + 4, true), start = offset + 8;
    if (start + length > bytes.length) throw new Error("Truncated speech audio.");
    if (tag(offset) === "fmt ") {
      if (formatSeen || length < 16) throw new Error("Invalid speech format.");
      formatSeen = true;
      const format = view.getUint16(start, true), channels = view.getUint16(start + 2, true);
      sampleRate = view.getUint32(start + 4, true);
      const bits = view.getUint16(start + 14, true);
      frameBytes = view.getUint16(start + 12, true);
      if (![1, 3].includes(format) || channels < 1 || channels > 2 || sampleRate < 8000 || sampleRate > 96000
        || !(format === 1 ? [16, 24, 32].includes(bits) : bits === 32)
        || frameBytes !== channels * bits / 8 || view.getUint32(start + 8, true) !== sampleRate * frameBytes) {
        throw new Error("Unsupported speech format.");
      }
    } else if (tag(offset) === "data") {
      if (dataSeen) throw new Error("Duplicate speech data.");
      dataSeen = true; dataLength = length;
    }
    offset = start + length + length % 2;
  }
  if (offset !== bytes.length || !frameBytes || !dataLength || dataLength % frameBytes
    || dataLength / frameBytes / sampleRate > 180) throw new Error("Invalid speech duration.");
}
export async function messageSpeechFile(binding: MessageSpeechBinding, bytes: Uint8Array<ArrayBuffer>): Promise<File> {
  messageSpeechBindingSchema.parse(binding);
  await validateMessageSpeech(binding.audio, bytes);
  return new File([bytes], binding.audio.assetId, { type: "audio/wav" });
}

export interface MessageSpeechContext {
  accountId: string; hostDeviceId: string; hostEpoch: string;
  request: Omit<MessageSpeechRequest, "requestId">;
}
type Pending = { context: MessageSpeechContext; request: MessageSpeechRequest; controller: AbortController;
  binding?: MessageSpeechBinding; chunks: Uint8Array<ArrayBuffer>[]; size: number; bytes?: Uint8Array<ArrayBuffer>;
  onPcm?: (pcm: Uint8Array) => void; pcmBytes: number; nextSequence?: number; failed?: Error };

function sameRange(left: MessageSpeechRequest["range"], right: MessageSpeechRequest["range"]): boolean {
  return left?.start === right?.start && left?.end === right?.end;
}

/** Expected audio only; signed completion must agree with the verified binary transfer. */
export class MessageSpeechReceiver {
  private readonly pending = new Map<string, Pending>();
  constructor(private readonly context: (messageId: string, model: MessageSpeechRequest["model"], speed: number, range?: MessageSpeechRequest["range"]) => Promise<MessageSpeechContext | undefined>,
    private readonly request: (request: MessageSpeechRequest) => Promise<MessageSpeechDelivery>,
    private readonly cancel: (request: MessageSpeechRequest) => Promise<void>) {}

  private async current(pending: Pending): Promise<void> {
    const context = await this.context(pending.request.messageId, pending.request.model, pending.request.speed, pending.request.range);
    if (pending.controller.signal.aborted || this.pending.get(pending.request.requestId) !== pending
      || await conversationWorkspaceValueDigest(context) !== await conversationWorkspaceValueDigest(pending.context)) {
      throw new DOMException("Speech request cancelled.", "AbortError");
    }
  }
  async load(messageId: string, model: MessageSpeechRequest["model"], speed: number, signal: AbortSignal, range?: MessageSpeechRequest["range"]): Promise<Uint8Array<ArrayBuffer>> {
    const context = await this.context(messageId, model, speed, range);
    if (signal.aborted) throw new DOMException("Speech request cancelled.", "AbortError");
    if (!context) throw new Error("Connect to the host to play this completed message.");
    if (this.pending.size >= 2) throw new Error("Speech is already being prepared.");
    const request = messageSpeechRequestSchema.parse({ ...context.request, requestId: crypto.randomUUID() });
    const pending: Pending = { context, request, controller: new AbortController(), chunks: [], size: 0, pcmBytes: 0 };
    this.pending.set(request.requestId, pending);
    const abort = () => {
      pending.controller.abort(); pending.chunks = []; pending.bytes = undefined;
      void this.cancel(request).catch(() => undefined);
    };
    signal.addEventListener("abort", abort, { once: true });
    let rejectAbort!: (error: Error) => void;
    const cancelled = new Promise<never>((_, reject) => { rejectAbort = reject; });
    const rejectCancelled = () => rejectAbort(new DOMException("Speech request cancelled.", "AbortError"));
    pending.controller.signal.addEventListener("abort", rejectCancelled, { once: true });
    try {
      const audio = await Promise.race([(async () => { await this.current(pending); return this.request(request); })(), cancelled]);
      await this.current(pending);
      if (!audio || !("assetId" in audio) || !pending.bytes || !pending.binding
        || await conversationWorkspaceValueDigest(audio) !== await conversationWorkspaceValueDigest(pending.binding.audio)) {
        throw new Error("Host response arrived without matching verified speech.");
      }
      return pending.bytes;
    } finally {
      signal.removeEventListener("abort", abort);
      pending.controller.signal.removeEventListener("abort", rejectCancelled);
      this.pending.delete(request.requestId); pending.chunks = []; pending.bytes = undefined;
    }
  }
  async createSink(input: MessageSpeechBinding, senderDeviceId: string): Promise<ReceiveSink<void>> {
    const binding = messageSpeechBindingSchema.parse(input), pending = this.pending.get(binding.requestId);
    const { audio: _audio, hostEpoch, ...request } = binding;
    if (!pending || pending.binding || senderDeviceId !== pending.context.hostDeviceId || hostEpoch !== pending.context.hostEpoch
      || await conversationWorkspaceValueDigest(request) !== await conversationWorkspaceValueDigest(pending.request)) {
      throw new Error("Unsolicited or mismatched speech transfer.");
    }
    await this.current(pending);
    if (pending.binding) throw new Error("Speech transfer already started.");
    pending.binding = binding;
    return { resumeOffset: 0,
      write: async (bytes) => {
        await this.current(pending);
        if (pending.bytes || bytes.length > 64 * 1024 || pending.size + bytes.length > binding.audio.byteLength) throw new Error("Invalid speech chunk.");
        pending.chunks.push(Uint8Array.from(bytes)); pending.size += bytes.length;
      },
      close: async () => {
        await this.current(pending);
        if (pending.bytes) throw new Error("Speech already committed.");
        const bytes = new Uint8Array(pending.size); let offset = 0;
        for (const chunk of pending.chunks) { bytes.set(chunk, offset); offset += chunk.length; }
        await validateMessageSpeech(binding.audio, bytes);
        await this.current(pending);
        pending.chunks = []; pending.bytes = bytes;
      },
      verifySha256: async (hash) => { await this.current(pending); return Boolean(pending.bytes) && hash === binding.audio.assetId; },
      abort: async () => { pending.chunks = []; pending.bytes = undefined; },
    };
  }

  /**
   * In-call Pocket audio. PCM is delivered through `onPcm` as frames arrive.
   * A whole WAV is returned only when the host sent no PCM.
   */
  async stream(messageId: string, model: MessageSpeechRequest["model"], speed: number, signal: AbortSignal,
    range: MessageSpeechRequest["range"], callId: string, onPcm: (pcm: Uint8Array) => void): Promise<Uint8Array<ArrayBuffer> | "pcm"> {
    const context = await this.context(messageId, model, speed, range);
    if (signal.aborted) throw new DOMException("Speech request cancelled.", "AbortError");
    if (!context) throw new Error("Connect to the host to play this completed message.");
    if (this.pending.size >= 2) throw new Error("Speech is already being prepared.");
    const request = messageSpeechRequestSchema.parse({ ...context.request, requestId: crypto.randomUUID(), callId });
    const pending: Pending = { context, request, controller: new AbortController(), chunks: [], size: 0, pcmBytes: 0, onPcm };
    this.pending.set(request.requestId, pending);
    const abort = () => {
      pending.controller.abort(); pending.chunks = []; pending.bytes = undefined;
      void this.cancel(request).catch(() => undefined);
    };
    signal.addEventListener("abort", abort, { once: true });
    let rejectAbort!: (error: Error) => void;
    const cancelled = new Promise<never>((_, reject) => { rejectAbort = reject; });
    const rejectCancelled = () => rejectAbort(pending.failed ?? new DOMException("Speech request cancelled.", "AbortError"));
    pending.controller.signal.addEventListener("abort", rejectCancelled, { once: true });
    try {
      const audio = await Promise.race([(async () => { await this.current(pending); return this.request(request); })(), cancelled]);
      if (pending.failed) throw pending.failed;
      await this.current(pending);
      if (audio && "streamed" in audio) {
        if (!pending.pcmBytes) throw new Error("Host ended the speech stream without audio.");
        return "pcm";
      }
      if (pending.pcmBytes || !audio || !("assetId" in audio) || !pending.bytes || !pending.binding
        || await conversationWorkspaceValueDigest(audio) !== await conversationWorkspaceValueDigest(pending.binding.audio)) {
        throw new Error(pending.pcmBytes ? "Speech arrived twice." : "Host response arrived without matching verified speech.");
      }
      return pending.bytes;
    } finally {
      signal.removeEventListener("abort", abort);
      pending.controller.signal.removeEventListener("abort", rejectCancelled);
      this.pending.delete(request.requestId); pending.chunks = []; pending.bytes = undefined;
    }
  }

  async acceptCallFrame(frame: CallSpeechFrame, senderDeviceId: string): Promise<void> {
    const parsed = callSpeechFrameSchema.parse(frame);
    const pending = this.pending.get(parsed.requestId);
    if (!pending?.onPcm || senderDeviceId !== pending.context.hostDeviceId || parsed.callId !== pending.request.callId
      || parsed.messageId !== pending.request.messageId || parsed.sequence < (pending.nextSequence ?? 0)) return;
    if (parsed.type === "start") {
      if (parsed.sequence !== 0 || parsed.accountId !== pending.context.accountId || parsed.hostEpoch !== pending.context.hostEpoch
        || parsed.conversationId !== pending.request.conversationId || parsed.textDigest !== pending.request.textDigest
        || !sameRange(parsed.range, pending.request.range)) throw new Error("Unsolicited or mismatched call speech.");
      await this.current(pending);
      pending.nextSequence = 1;
      return;
    }
    if (pending.nextSequence !== parsed.sequence) return;
    pending.nextSequence = parsed.sequence + 1;
    await this.current(pending);
    if (parsed.type === "pcm") {
      const bytes = decodeCallSpeechPcm(parsed.pcm);
      if (pending.pcmBytes + bytes.byteLength > CALL_SPEECH_MAX_BYTES) throw new Error("Call speech exceeded its buffer.");
      pending.pcmBytes += bytes.byteLength;
      pending.onPcm(bytes);
      return;
    }
    if (parsed.type === "error") {
      pending.failed = new Error("Call speech failed.");
      pending.controller.abort();
    }
  }

  close(): void {
    for (const pending of this.pending.values()) {
      pending.controller.abort(); pending.chunks = []; pending.bytes = undefined;
      void this.cancel(pending.request).catch(() => undefined);
    }
    this.pending.clear();
  }
}
