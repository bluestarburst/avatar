/** Bounded application framing for OpenRTC's protected device messages.
 * OpenRTC owns peer admission and delivery; Assistant only splits its own
 * protocol envelopes below the native peer-message payload ceiling. */
const PROTOCOL = "assistant.native-frame.v1";
const CHUNK_BYTES = 16 * 1024;
const MAX_PENDING = 8;
const MAX_AGE_MS = 30_000;

export type NativeChannelFrame = {
  protocol: typeof PROTOCOL;
  messageId: string;
  index: number;
  total: number;
  data: string;
};

type Pending = {
  total: number;
  chunks: Array<Uint8Array | undefined>;
  received: number;
  bytes: number;
  createdAt: number;
};

export function isNativeChannelFrame(value: unknown): value is NativeChannelFrame {
  return !!value && typeof value === "object" && "protocol" in value
    && value.protocol === PROTOCOL;
}

export function nativeChannelFrames(bytes: Uint8Array): NativeChannelFrame[] {
  const total = Math.ceil(bytes.byteLength / CHUNK_BYTES);
  if (total < 1) throw new Error("Assistant native frame cannot be empty.");
  const messageId = crypto.randomUUID();
  const frames: NativeChannelFrame[] = [];
  for (let index = 0; index < total; index += 1) {
    const chunk = bytes.subarray(index * CHUNK_BYTES, (index + 1) * CHUNK_BYTES);
    frames.push({ protocol: PROTOCOL, messageId, index, total, data: btoa(String.fromCharCode(...chunk)) });
  }
  return frames;
}

export function nativeChannelNeedsFraming(bytes: Uint8Array): boolean {
  return bytes.byteLength > CHUNK_BYTES;
}

export class NativeChannelFrameAssembler {
  private pending = new Map<string, Pending>();

  constructor(private readonly maxBytes: number) {}

  accept(peerId: string, value: unknown): Uint8Array | null {
    const now = Date.now();
    for (const [key, pending] of this.pending) {
      if (now - pending.createdAt > MAX_AGE_MS) this.pending.delete(key);
    }
    if (!isNativeChannelFrame(value)) throw new Error("Assistant native frame protocol is missing.");
    const frame = value as Partial<NativeChannelFrame>;
    const maxChunks = Math.ceil(this.maxBytes / CHUNK_BYTES);
    if (!frame.messageId || !/^[a-f0-9-]{36}$/iu.test(frame.messageId)
      || !Number.isInteger(frame.index) || !Number.isInteger(frame.total)
      || (frame.index ?? -1) < 0 || (frame.total ?? 0) < 1
      || (frame.total ?? 0) > maxChunks || (frame.index ?? 0) >= (frame.total ?? 0)
      || typeof frame.data !== "string" || frame.data.length > Math.ceil(CHUNK_BYTES * 4 / 3) + 4
      || !/^[A-Za-z0-9+/]*={0,2}$/u.test(frame.data)) {
      throw new Error("Assistant native frame metadata is invalid.");
    }
    const key = `${peerId}\u0000${frame.messageId}`;
    let pending = this.pending.get(key);
    if (!pending) {
      if (this.pending.size >= MAX_PENDING) this.pending.delete(this.pending.keys().next().value!);
      pending = { total: frame.total!, chunks: new Array(frame.total), received: 0, bytes: 0, createdAt: now };
      this.pending.set(key, pending);
    }
    if (pending.total !== frame.total) {
      this.pending.delete(key);
      throw new Error("Assistant native frame count changed.");
    }
    const decoded = Uint8Array.from(atob(frame.data), (character) => character.charCodeAt(0));
    if (decoded.byteLength < 1 || decoded.byteLength > CHUNK_BYTES) {
      this.pending.delete(key);
      throw new Error("Assistant native frame payload is invalid.");
    }
    const previous = pending.chunks[frame.index!];
    if (previous) {
      if (previous.byteLength !== decoded.byteLength || previous.some((byte, index) => byte !== decoded[index])) {
        this.pending.delete(key);
        throw new Error("Assistant native frame duplicate changed.");
      }
      return null;
    }
    pending.chunks[frame.index!] = decoded;
    pending.received += 1;
    pending.bytes += decoded.byteLength;
    if (pending.bytes > this.maxBytes) {
      this.pending.delete(key);
      throw new Error("Assistant native message exceeds its frame limit.");
    }
    if (pending.received !== pending.total) return null;
    const result = new Uint8Array(pending.bytes);
    let offset = 0;
    for (const chunk of pending.chunks) {
      if (!chunk) throw new Error("Assistant native message has a missing frame.");
      result.set(chunk, offset);
      offset += chunk.byteLength;
    }
    this.pending.delete(key);
    return result;
  }

  clear(): void { this.pending.clear(); }
}
