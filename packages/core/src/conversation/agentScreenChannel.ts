import type { ChannelDescriptor } from "openrtc/runtime";
import { NativeChannelFrameAssembler, isNativeChannelFrame, nativeChannelFrames } from "../nativeChannelFrames.js";
import { AGENT_SCREEN_MAX_FRAME_BYTES, decodeAgentScreenFrame, encodeAgentScreenFrame, type AgentScreenFrame } from "./agentScreen.js";

export const AGENT_SCREEN_CHANNEL_DESCRIPTOR: ChannelDescriptor = {
  id: "assistant_screen", kind: "conversation", ownership: "shared", peerModel: "device-first",
  routing: "stream-envelope", readiness: "settled-peer", promotionPolicy: "eligible",
  signalingPolicy: "hosted", description: "Ephemeral Assistant computer captures and receipts",
};

/** Product framing only. OpenRTC owns the admitted channel and all connection recovery. */
export class AgentScreenChannel {
  private readonly frames = new NativeChannelFrameAssembler(AGENT_SCREEN_MAX_FRAME_BYTES);
  private readonly pending = new Map<string, { peerId: string; frame: AgentScreenFrame; resolve(): void; reject(error: Error): void }>();
  private generation = 0;

  constructor(
    private readonly send: (peerId: string, value: unknown) => Promise<void>,
    private readonly receive: (peerId: string, frame: AgentScreenFrame) => Promise<void>,
    private readonly timeoutMs = 30_000,
  ) {}

  async sendFrame(peerId: string, frame: AgentScreenFrame): Promise<void> {
    const bytes = encodeAgentScreenFrame(frame);
    if (this.pending.size >= 8) throw new Error("Too many pending screen captures.");
    const key = crypto.randomUUID();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const receipt = new Promise<void>((resolve, reject) => {
      this.pending.set(key, { peerId, frame, resolve, reject });
      timer = setTimeout(() => reject(new Error("Agent screen receipt timed out.")), this.timeoutMs);
    });
    const generation = this.generation;
    const send = async () => {
      for (const chunk of nativeChannelFrames(bytes)) {
        if (generation !== this.generation || !this.pending.has(key)) throw new Error("Agent screen transfer stopped.");
        await this.send(peerId, { type: "capture", receiptId: key, chunk });
      }
    };
    try { await Promise.all([receipt, send()]); }
    finally { clearTimeout(timer); this.pending.delete(key); }
  }

  async accept(peerId: string, value: unknown): Promise<void> {
    if (!value || typeof value !== "object") throw new Error("Invalid screen channel message.");
    const message = value as Record<string, unknown>;
    if (typeof message.receiptId !== "string" || !/^[a-f0-9-]{36}$/iu.test(message.receiptId)) throw new Error("Invalid screen receipt ID.");
    if (message.type === "receipt") {
      const pending = this.pending.get(message.receiptId);
      if (!pending || pending.peerId !== peerId) return;
      if (message.conversationId !== pending.frame.conversationId || message.runId !== pending.frame.runId
        || message.captureId !== pending.frame.captureId) throw new Error("Screen receipt does not match capture.");
      pending.resolve();
      return;
    }
    if (message.type !== "capture" || !isNativeChannelFrame(message.chunk)) throw new Error("Invalid screen capture message.");
    const generation = this.generation;
    // Scope chunks to both sender and receipt, so concurrent captures cannot mix.
    const bytes = this.frames.accept(`${peerId}:${message.receiptId}`, message.chunk);
    if (!bytes) return;
    const frame = decodeAgentScreenFrame(bytes);
    await this.receive(peerId, frame);
    if (generation !== this.generation) return;
    await this.send(peerId, { type: "receipt", receiptId: message.receiptId,
      conversationId: frame.conversationId, runId: frame.runId, captureId: frame.captureId });
  }

  close(): void {
    this.generation += 1;
    this.frames.clear();
    for (const pending of this.pending.values()) pending.reject(new Error("Agent screen channel closed."));
    this.pending.clear();
  }
}
