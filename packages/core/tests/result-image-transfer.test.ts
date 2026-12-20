import { describe, expect, it } from "vitest";
import { pairedAvenues } from "./support/paired-transfer.js";
import { createTransfer, RECEIVER_WAIT_METADATA_KEY } from "openrtc-file-transfer";
import {
  RESULT_IMAGE_CHANNEL_DESCRIPTOR, resultImageBindingFromHeader, resultImageFile,
  resultImageTransferMetadata, type ResultImageTransferBinding,
} from "../src/conversation/resultImageTransfer.js";

async function fixture() {
  const bytes = new Uint8Array(100_000);
  bytes.set([137, 80, 78, 71, 13, 10, 26, 10]);
  const hash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
    (byte) => byte.toString(16).padStart(2, "0")).join("");
  const binding: ResultImageTransferBinding = { requestId: "request-1", conversationId: "chat-1",
    messageId: "message-1", toolCallId: "capture-1", hostEpoch: "epoch-1",
    image: { assetId: hash, mimeType: "image/png", byteLength: bytes.length } };
  return { bytes, binding, dataUrl: `data:image/png;base64,${Buffer.from(bytes).toString("base64")}` };
}

describe("saved result image scoped transfer", () => {
  it("uses bounded SDK streams and waits for receiver commit and integrity ACK", async () => {
    const { bytes, binding, dataUrl } = await fixture();
    const { clients, segmentSizes } = pairedAvenues(RESULT_IMAGE_CHANNEL_DESCRIPTOR.id);
    const options = { routing: "segmented-stream" as const, channel: RESULT_IMAGE_CHANNEL_DESCRIPTOR,
      chunkBytes: 32 * 1024, maxFileBytes: 8 * 1024 * 1024, ackTimeoutMs: 1_000, maxRecoveryAttempts: 0 };
    let committed = false;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const received: Uint8Array[] = [];
    const sender = createTransfer<void>(clients[0]!, options);
    const receiver = createTransfer<void>(clients[1]!, { ...options, createReceiveSink: async (header, peer) => {
      expect(peer).toBe("device-0");
      expect(resultImageBindingFromHeader(header)).toEqual(binding);
      return { resumeOffset: 0, write: async (chunk) => { received.push(chunk); },
        close: async () => { await gate; committed = true; }, abort: async () => undefined,
        verifySha256: async (hash) => committed && hash === binding.image.assetId };
    } });
    receiver.onIncoming({ onFile: () => undefined });
    let completed = false;
    const sent = sender.send("device-1", await resultImageFile(binding, dataUrl), {
      transferId: binding.requestId, metadata: resultImageTransferMetadata(binding), integrity: "sha256",
    }).then(() => { completed = true; });
    while (received.reduce((sum, chunk) => sum + chunk.length, 0) < bytes.length) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(completed).toBe(false);
    release();
    await sent;
    expect(committed).toBe(true);
    expect(Buffer.concat(received)).toEqual(Buffer.from(bytes));
    expect(Math.max(...segmentSizes)).toBeLessThan(33 * 1024);
    sender.dispose(); receiver.dispose();
  });

  it("rejects mismatched metadata, partial resume, unsafe paths, MIME, length and hash", async () => {
    const { binding, dataUrl } = await fixture();
    const header = { version: 1 as const, transferId: binding.requestId, name: binding.image.assetId,
      size: binding.image.byteLength, sha256: binding.image.assetId, mimeType: binding.image.mimeType,
      metadata: resultImageTransferMetadata(binding) };
    expect(resultImageBindingFromHeader(header)).toEqual(binding);
    for (const changed of [{ name: "../image" }, { offset: 1 }, { sha256: "bad" },
      { size: 8 * 1024 * 1024 + 1 }, { metadata: { ...header.metadata, extra: "unexpected" } }]) {
      expect(() => resultImageBindingFromHeader({ ...header, ...changed })).toThrow();
    }
    await expect(resultImageFile({ ...binding, image: { ...binding.image, assetId: "a".repeat(64) } }, dataUrl)).rejects.toThrow("integrity");
    await expect(resultImageFile({ ...binding, image: { ...binding.image, byteLength: 1 } }, dataUrl)).rejects.toThrow("length");
    await expect(resultImageFile(binding, dataUrl.replace("image/png", "image/jpeg"))).rejects.toThrow();
  });

  it("accepts OpenRTC receive-wait metadata and still rejects unknown product keys", async () => {
    const { binding } = await fixture();
    const header = { version: 1 as const, transferId: binding.requestId, name: binding.image.assetId,
      size: binding.image.byteLength, sha256: binding.image.assetId, mimeType: binding.image.mimeType,
      metadata: resultImageTransferMetadata(binding) };
    expect(resultImageBindingFromHeader({ ...header, metadata: {
      ...header.metadata, [RECEIVER_WAIT_METADATA_KEY]: "1",
    } })).toEqual(binding);
    expect(() => resultImageBindingFromHeader({ ...header,
      metadata: { ...header.metadata, extra: "unexpected" } })).toThrow(/Unrecognized key/);
  });
});
