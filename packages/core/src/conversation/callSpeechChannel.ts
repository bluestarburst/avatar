import { NativeChannelFrameAssembler, isNativeChannelFrame, nativeChannelFrames } from "../nativeChannelFrames.js";
import {
  CALL_SPEECH_CREDIT, CALL_SPEECH_MAX_FRAME_BYTES, decodeCallSpeechFrame, encodeCallSpeechFrame, type CallSpeechFrame,
} from "./callSpeech.js";

type OpenTurn = { callId: string; messageId: string; next: number; openedAt: number };

/**
 * Product framing only. OpenRTC owns the admitted channel and all connection recovery.
 * A receipt frees one credit. Frames for a retired call, turn, or sequence are acknowledged
 * and dropped so a slow phone cannot be asked to play audio the call has already left.
 */
export class CallSpeechChannel {
  private readonly frames = new NativeChannelFrameAssembler(CALL_SPEECH_MAX_FRAME_BYTES);
  private readonly pending = new Map<string, { peerId: string; frame: CallSpeechFrame; resolve(): void; reject(error: Error): void }>();
  private readonly open = new Map<string, OpenTurn>();
  private readonly credit: Array<(error?: Error) => void> = [];
  private gate: Promise<void> = Promise.resolve();
  private generation = 0;

  constructor(
    private readonly send: (peerId: string, value: unknown) => Promise<void>,
    private readonly receive: (peerId: string, frame: CallSpeechFrame) => Promise<void>,
    private readonly timeoutMs = 30_000,
  ) {}

  async sendFrame(peerId: string, frame: CallSpeechFrame): Promise<void> {
    const bytes = encodeCallSpeechFrame(frame);
    const generation = this.generation;
    const previous = this.gate;
    let releaseGate!: () => void;
    this.gate = new Promise(resolve => { releaseGate = resolve; });
    await previous;
    let key = "";
    let timer: ReturnType<typeof setTimeout> | undefined;
    let receipt!: Promise<void>;
    try {
      if (generation !== this.generation) throw new Error("Call speech transfer stopped.");
      while (this.pending.size >= CALL_SPEECH_CREDIT) {
        await this.waitForCredit(generation);
        if (generation !== this.generation) throw new Error("Call speech transfer stopped.");
      }
      key = crypto.randomUUID();
      receipt = new Promise<void>((resolve, reject) => {
        this.pending.set(key, { peerId, frame, resolve, reject });
        timer = setTimeout(() => reject(new Error("Call speech receipt timed out.")), this.timeoutMs);
      });
    } finally { releaseGate(); }
    const send = async () => {
      for (const chunk of nativeChannelFrames(bytes)) {
        if (generation !== this.generation || !this.pending.has(key)) throw new Error("Call speech transfer stopped.");
        await this.send(peerId, { type: "speech", receiptId: key, chunk });
      }
    };
    try { await Promise.all([receipt, send()]); }
    finally {
      clearTimeout(timer);
      this.pending.delete(key);
      this.releaseCredit();
    }
  }

  async accept(peerId: string, value: unknown): Promise<void> {
    if (!value || typeof value !== "object") throw new Error("Invalid call speech message.");
    const message = value as Record<string, unknown>;
    if (typeof message.receiptId !== "string" || !/^[a-f0-9-]{36}$/iu.test(message.receiptId)) throw new Error("Invalid call speech receipt ID.");
    if (message.type === "receipt") {
      const pending = this.pending.get(message.receiptId);
      if (!pending || pending.peerId !== peerId) return;
      if (message.callId !== pending.frame.callId || message.requestId !== pending.frame.requestId
        || message.sequence !== pending.frame.sequence) throw new Error("Call speech receipt does not match its frame.");
      pending.resolve();
      return;
    }
    if (message.type !== "speech" || !isNativeChannelFrame(message.chunk)) throw new Error("Invalid call speech message.");
    const generation = this.generation;
    const bytes = this.frames.accept(`${peerId}:${message.receiptId}`, message.chunk);
    if (!bytes) return;
    const frame = decodeCallSpeechFrame(bytes);
    const admission = this.admit(frame);
    if (admission === "play") {
      await this.receive(peerId, frame);
      if (generation !== this.generation) return;
    }
    await this.send(peerId, {
      type: "receipt", receiptId: message.receiptId, callId: frame.callId,
      requestId: frame.requestId, sequence: frame.sequence,
    });
  }

  /** Drop anything still queued for a call that has ended. */
  retireCall(callId: string): void {
    for (const [requestId, turn] of this.open) if (turn.callId === callId) this.open.delete(requestId);
  }

  close(): void {
    this.generation += 1;
    this.frames.clear();
    this.open.clear();
    for (const pending of this.pending.values()) pending.reject(new Error("Call speech channel closed."));
    this.pending.clear();
    for (const waiter of this.credit.splice(0)) waiter(new Error("Call speech channel closed."));
  }

  private admit(frame: CallSpeechFrame): "play" | "drop" {
    if (frame.type === "start") {
      if (frame.sequence !== 0) throw new Error("Call speech start is out of order.");
      if (this.open.has(frame.requestId)) return "drop";
      for (const [requestId, turn] of this.open) if (turn.callId !== frame.callId) this.open.delete(requestId);
      if (this.open.size >= 2 && !this.open.has(frame.requestId)) {
        const oldest = [...this.open.entries()].sort((left, right) => left[1].openedAt - right[1].openedAt)[0]!;
        this.open.delete(oldest[0]);
      }
      this.open.set(frame.requestId, { callId: frame.callId, messageId: frame.messageId, next: 1, openedAt: Date.now() });
      return "play";
    }
    const turn = this.open.get(frame.requestId);
    if (!turn || turn.callId !== frame.callId || turn.messageId !== frame.messageId || frame.sequence < turn.next) return "drop";
    if (frame.sequence !== turn.next) throw new Error("Call speech frame skipped a sequence.");
    turn.next += 1;
    if (frame.type === "end" || frame.type === "error") this.open.delete(frame.requestId);
    return "play";
  }

  private waitForCredit(generation: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const waiter = (error?: Error) => {
        clearTimeout(timer);
        const index = this.credit.indexOf(waiter);
        if (index >= 0) this.credit.splice(index, 1);
        if (generation !== this.generation) reject(new Error("Call speech transfer stopped."));
        else if (error) reject(error);
        else resolve();
      };
      const timer = setTimeout(() => waiter(new Error("Call speech credit timed out.")), this.timeoutMs);
      this.credit.push(waiter);
    });
  }

  private releaseCredit(): void {
    this.credit.shift()?.();
  }
}
