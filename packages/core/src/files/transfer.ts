import { createTransfer, withReceiverWaitCapability, type FileTransferHeader, type ReceiveSink, type TransferClient, type TransferProgress } from "openrtc-file-transfer";
import { FILE_BYTES_CHANNEL_DESCRIPTOR, type FileOffer } from "./protocol.js";

const MIME = "application/octet-stream";
/** Larger than any file system the apps run on; the receiver streams to disk. */
const MAX_FILE_BYTES = 2 ** 50;
/** One read from the computer's disk serves many 48 KiB chunks. */
const READ_BYTES = 1024 * 1024;

/** The same header for every attempt, so the receiver can tell it is the same file. */
export function fileHeader(transferId: string, offer: FileOffer): FileTransferHeader {
  return withReceiverWaitCapability({ version: 1, transferId, name: offer.name, size: offer.size, mimeType: MIME, sha256: offer.sha256 });
}

/** A file that is read piece by piece, so a large one never sits in memory. */
export function streamedFile(offer: FileOffer, read: (offset: number, length: number) => Promise<Uint8Array>): File {
  let block: { offset: number; bytes: Promise<Uint8Array> } | undefined;
  const at = (offset: number) => {
    if (block?.offset !== offset) block = { offset, bytes: read(offset, Math.min(READ_BYTES, offer.size - offset)) };
    return block.bytes;
  };
  const slice = (from = 0, to = offer.size) => ({
    async arrayBuffer() {
      const end = Math.min(to, offer.size);
      const out = new Uint8Array(Math.max(0, end - from));
      for (let cursor = from; cursor < end;) {
        const start = cursor - cursor % READ_BYTES;
        const bytes = (await at(start)).subarray(cursor - start, Math.min(end - start, READ_BYTES));
        if (!bytes.byteLength) throw new Error("The file changed while it was sent.");
        out.set(bytes, cursor - from);
        cursor += bytes.byteLength;
      }
      return out.buffer;
    },
  });
  return { name: offer.name, size: offer.size, type: MIME, slice } as unknown as File;
}

export interface FileTransferOptions {
  deviceFor(peerId: string): Promise<string>;
  createSink(header: FileTransferHeader, senderDeviceId: string): Promise<ReceiveSink<void>>;
  onProgress(progress: TransferProgress): void;
  onError(error: Error): void;
}

/** The published transfer on its own channel. It owns chunks, offsets, resume and the SHA-256 check. */
export function createFileTransfers(client: TransferClient, options: FileTransferOptions) {
  const transfers = createTransfer<void>(client, {
    routing: "segmented-stream", channel: FILE_BYTES_CHANNEL_DESCRIPTOR, maxFileBytes: MAX_FILE_BYTES, windowChunks: 32,
    createReceiveSink: async (header, peerId) => options.createSink(header, await options.deviceFor(peerId)),
  });
  const stop = transfers.onIncoming({ onFile: () => undefined, onProgress: options.onProgress, onError: options.onError });
  return {
    send: (peerId: string, header: FileTransferHeader, source: File, signal: AbortSignal) =>
      transfers.sendAccepted(peerId, { header, openSource: async () => source }, { signal }),
    close() { stop(); transfers.dispose(); },
  };
}
export type { FileTransferHeader, ReceiveSink, TransferProgress };
