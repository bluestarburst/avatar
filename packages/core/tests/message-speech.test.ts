import { describe, expect, it, vi } from "vitest";
import { MessageSpeechReceiver, messageSpeechFromHeader, messageSpeechMetadata, speechDigest,
  validateMessageSpeech, type MessageSpeechContext } from "../src/conversation/messageSpeechTransfer.js";
import { speechWave } from "./fixtures/speech.js";
import { createTransfer, type TransferClient } from "openrtc-file-transfer";
import { MESSAGE_SPEECH_CHANNEL_DESCRIPTOR, messageSpeechFile } from "../src/conversation/messageSpeechTransfer.js";

async function fixture() {
  const bytes = speechWave(), audio = { assetId: await speechDigest(bytes), byteLength: bytes.length, mimeType: "audio/wav" as const };
  const context: MessageSpeechContext = { accountId: "account", hostDeviceId: "host", hostEpoch: "epoch",
    request: { conversationId: "chat", messageId: "reply", model: "pocket", speed: 1, textDigest: "a".repeat(64) } };
  return { bytes, audio, context };
}
describe("requested host speech", () => {
  it("carries WAV bytes through the published bidirectional file protocol with receiver integrity and completion ACKs", async () => {
    const { bytes, audio, context } = await fixture();
    // Scoped Web Streams stand in for the carrier; the published SDK owns frames, chunks and ACKs.
    const callbacks = new Map<string, (incoming: unknown) => unknown>();
    const endpoint = (id: string, peer: string) => ({
      channels: {
        register: () => undefined, unregister: () => undefined,
        onIncomingChannel: (_channel: string, callback: (incoming: unknown) => unknown) => {
          callbacks.set(id, callback); return () => callbacks.delete(id);
        },
        openBi: async () => {
          const outgoing = new TransformStream<Uint8Array>(), returning = new TransformStream<Uint8Array>();
          callbacks.get(peer)!({ type: "bi", remoteNodeId: id, channel: MESSAGE_SPEECH_CHANNEL_DESCRIPTOR,
            stream: { readable: outgoing.readable, writable: returning.writable } });
          return { readable: returning.readable, writable: outgoing.writable };
        },
      },
    }) as unknown as TransferClient;
    const sender = createTransfer<void>(endpoint("host", "client"), { channel: MESSAGE_SPEECH_CHANNEL_DESCRIPTOR,
      routing: "stream", chunkBytes: 1024, maxFileBytes: 8 * 1024 * 1024, ackTimeoutMs: 1000, maxRecoveryAttempts: 0 });
    let receiver!: MessageSpeechReceiver, chunkCount = 0;
    const incoming = createTransfer<void>(endpoint("client", "host"), { channel: MESSAGE_SPEECH_CHANNEL_DESCRIPTOR,
      routing: "stream", chunkBytes: 1024, maxFileBytes: 8 * 1024 * 1024, ackTimeoutMs: 1000, maxRecoveryAttempts: 0,
      createReceiveSink: async (header, peer) => {
        const sink = await receiver.createSink(messageSpeechFromHeader(header), peer);
        return { ...sink, write: async bytes => { chunkCount++; await sink.write(bytes); } };
      } });
    sender.onIncoming({ onFile: () => undefined }); incoming.onIncoming({ onFile: () => undefined });
    receiver = new MessageSpeechReceiver(async () => context, async request => {
      const binding = { ...request, hostEpoch: context.hostEpoch, audio };
      await sender.send("client", await messageSpeechFile(binding, bytes), {
        transferId: request.requestId, metadata: messageSpeechMetadata(binding), integrity: "sha256" });
      return audio;
    }, async () => undefined);
    try {
      expect(await receiver.load("reply", "pocket", 1, new AbortController().signal)).toEqual(bytes);
      expect(chunkCount).toBeGreaterThan(1);
    } finally { receiver.close(); sender.dispose(); incoming.dispose(); }
  });
  it("receives exact bounded audio only from the enrolled host and agrees with the signed completion", async () => {
    const { bytes, audio, context } = await fixture();
    context.request.range = { start: 4, end: 32 };
    let receiver!: MessageSpeechReceiver;
    receiver = new MessageSpeechReceiver(async () => context, async request => {
      const binding = { ...request, hostEpoch: context.hostEpoch, audio };
      const header = { version: 1 as const, transferId: request.requestId, name: audio.assetId, sha256: audio.assetId,
        size: bytes.length, mimeType: audio.mimeType, metadata: messageSpeechMetadata(binding) };
      expect(messageSpeechFromHeader(header)).toEqual(binding);
      expect(() => messageSpeechFromHeader({ ...header, offset: 1 })).toThrow();
      await expect(receiver.createSink(binding, "other-host")).rejects.toThrow("Unsolicited");
      await expect(receiver.createSink({ ...binding, textDigest: "b".repeat(64) }, "host")).rejects.toThrow("Unsolicited");
      await expect(receiver.createSink({ ...binding, range: { start: 0, end: 32 } }, "host")).rejects.toThrow("Unsolicited");
      const sink = await receiver.createSink(binding, "host");
      await expect(receiver.createSink(binding, "host")).rejects.toThrow("Unsolicited");
      await sink.write(bytes.subarray(0, 100)); await sink.write(bytes.subarray(100)); await sink.close();
      expect(await sink.verifySha256!(audio.assetId)).toBe(true);
      return audio;
    }, async () => undefined);
    expect(await receiver.load("reply", "pocket", 1, new AbortController().signal)).toEqual(bytes);
    const premature = new MessageSpeechReceiver(async () => context, async () => audio, async () => undefined);
    await expect(premature.load("reply", "pocket", 1, new AbortController().signal)).rejects.toThrow("without matching");
  });

  it("cancels pending synthesis promptly and prevents late audio after account or conversation retirement", async () => {
    const { bytes, audio, context } = await fixture();
    let current: MessageSpeechContext | undefined = context;
    const cancel = vi.fn().mockResolvedValue(undefined);
    let receiver!: MessageSpeechReceiver, lateSink!: Awaited<ReturnType<MessageSpeechReceiver["createSink"]>>;
    let started!: () => void; const ready = new Promise<void>(resolve => { started = resolve; });
    receiver = new MessageSpeechReceiver(async () => current, async request => {
      lateSink = await receiver.createSink({ ...request, hostEpoch: context.hostEpoch, audio }, "host");
      started(); return new Promise(() => undefined);
    }, cancel);
    const controller = new AbortController();
    const work = receiver.load("reply", "pocket", 1, controller.signal);
    const rejection = expect(work).rejects.toThrow("cancelled");
    await ready; controller.abort(); await rejection;
    expect(cancel).toHaveBeenCalledOnce();
    await expect(lateSink.write(bytes)).rejects.toThrow("cancelled");
    current = undefined;
    await expect(receiver.load("reply", "pocket", 1, new AbortController().signal)).rejects.toThrow("Connect");
    receiver.close();
  });

  it("rejects corrupt, malformed and excessive decoded audio before playback", async () => {
    const { bytes, audio } = await fixture();
    await validateMessageSpeech(audio, bytes);
    const corrupt = bytes.slice(); corrupt[60] ^= 1;
    await expect(validateMessageSpeech(audio, corrupt)).rejects.toThrow("integrity");
    for (const offset of [4, 24, 32, 40]) {
      const malformed = bytes.slice(); new DataView(malformed.buffer).setUint32(offset, 0xffffffff, true);
      await expect(validateMessageSpeech({ ...audio, assetId: await speechDigest(malformed) }, malformed)).rejects.toThrow();
    }
    const excessive = { ...audio, byteLength: 8 * 1024 * 1024 + 1 };
    await expect(validateMessageSpeech(excessive, bytes)).rejects.toThrow();
  });
});
