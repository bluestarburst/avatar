import { NativeChannelFrameAssembler, isNativeChannelFrame, nativeChannelFrames, nativeChannelNeedsFraming } from "../nativeChannelFrames.js";
import { FILES_MAX_MESSAGE_BYTES, filesMessageSchema, type FileAnswer, type SignedFileRequest } from "./protocol.js";

/** What OpenRTC provides: the settled peer of a device, and the device of an admitted peer. */
export interface FilesChannelLink {
  sendTo(peerId: string, message: unknown): Promise<unknown> | unknown;
  peerFor(deviceId: string): Promise<string>;
  deviceFor(peerId: string): Promise<string>;
}
export type FilesAnswerer = (request: SignedFileRequest, senderDeviceId: string, peerId: string) => Promise<unknown>;

interface Call { peerId?: string; resolve(answer: FileAnswer): void; reject(error: Error): void }

/** Carries file questions and answers over a connection OpenRTC owns. Nothing is queued, repeated or dialled here. */
export class FilesChannel {
  private readonly calls = new Map<string, Call>();
  private readonly frames = new Map<string, NativeChannelFrameAssembler>();

  constructor(private readonly link: FilesChannelLink, private readonly answer: FilesAnswerer | undefined) {}

  /** `limitMs` covers the whole exchange. Without it the caller stops the wait through `signal`. */
  async request(deviceId: string, message: SignedFileRequest, options: { limitMs?: number; signal?: AbortSignal } = {}): Promise<unknown> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const reply = await new Promise<FileAnswer>((resolve, reject) => {
        const call: Call = { resolve, reject };
        const stop = () => reject(options.signal?.reason instanceof Error ? options.signal.reason : new Error("Stopped."));
        if (options.signal?.aborted) return stop();
        options.signal?.addEventListener("abort", stop, { once: true });
        if (options.limitMs) timer = setTimeout(() => reject(new Error("That device did not answer in time.")), options.limitMs);
        this.calls.set(message.requestId, call);
        void this.link.peerFor(deviceId).then(async (peerId) => {
          if (this.calls.get(message.requestId) !== call) return;
          call.peerId = peerId;
          await this.send(peerId, message);
        }).catch(reject);
      });
      if (reply.error !== undefined) throw new Error(reply.error);
      return reply.result;
    } finally {
      clearTimeout(timer);
      this.calls.delete(message.requestId);
    }
  }

  async accept(peerId: string, value: unknown): Promise<void> {
    let message = value;
    if (isNativeChannelFrame(value)) {
      let frames = this.frames.get(peerId);
      if (!frames) this.frames.set(peerId, frames = new NativeChannelFrameAssembler(FILES_MAX_MESSAGE_BYTES));
      const bytes = frames.accept(peerId, value);
      if (!bytes) return;
      message = JSON.parse(new TextDecoder().decode(bytes));
    }
    const parsed = filesMessageSchema.parse(message);
    if (parsed.type === "files.answer") {
      const call = this.calls.get(parsed.requestId);
      if (call && call.peerId === peerId) call.resolve(parsed);
      return;
    }
    const answer: FileAnswer = { type: "files.answer", version: 1, requestId: parsed.requestId };
    try {
      if (!this.answer) throw new Error("This device does not share files.");
      answer.result = await this.answer(parsed, await this.link.deviceFor(peerId), peerId);
      if (new TextEncoder().encode(JSON.stringify(answer)).byteLength > FILES_MAX_MESSAGE_BYTES) { delete answer.result; throw new Error("The answer is too long."); }
    } catch (error) {
      answer.error = (error instanceof Error ? error.message : String(error)).slice(0, 1000) || "This did not work.";
    }
    await this.send(peerId, answer);
  }

  close(): void {
    for (const call of this.calls.values()) call.reject(new Error("Your devices are not connected."));
    this.calls.clear();
    this.frames.clear();
  }

  private async send(peerId: string, message: SignedFileRequest | FileAnswer): Promise<void> {
    const bytes = new TextEncoder().encode(JSON.stringify(message));
    if (!nativeChannelNeedsFraming(bytes)) await this.link.sendTo(peerId, message);
    else for (const frame of nativeChannelFrames(bytes)) await this.link.sendTo(peerId, frame);
  }
}
