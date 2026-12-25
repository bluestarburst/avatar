import { createHash } from "node:crypto";
import { createDeviceSigningIdentity } from "../../src/conversation/deviceIdentity.js";
import { FilesChannel } from "../../src/files/channel.js";
import { DeviceFiles, type FileSource, type FileStore } from "../../src/files/deviceFiles.js";
import { FILE_BYTES_CHANNEL_DESCRIPTOR } from "../../src/files/protocol.js";
import { createFileTransfers } from "../../src/files/transfer.js";
import { pairedAvenues } from "./paired-transfer.js";

export const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** A store that keeps unfinished files by their content, as the Rust one does. */
export function memoryStore() {
  const parts = new Map<string, Uint8Array[]>();
  const open = new Map<string, { key: string; offer: Parameters<FileStore["begin"]>[1] }>();
  const saved = new Map<string, Uint8Array>();
  const begun: number[] = [];
  const length = (key: string) => (parts.get(key) ?? []).reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const store: FileStore = {
    begin: async (transferId, offer) => {
      const key = `${offer.from}/${offer.id}/${offer.sha256}`;
      open.set(transferId, { key, offer });
      begun.push(length(key));
      return length(key);
    },
    write: async (transferId, bytes) => { const { key } = open.get(transferId)!; parts.set(key, [...parts.get(key) ?? [], bytes.slice()]); },
    checkpoint: async () => undefined,
    finish: async (transferId) => {
      const { key, offer } = open.get(transferId)!;
      const bytes = Buffer.concat(parts.get(key) ?? []);
      parts.delete(key);
      if (sha256(bytes) !== offer.sha256) throw new Error("The file arrived damaged, so it was not saved. Try again.");
      saved.set(offer.name, bytes);
      return { name: offer.name, folder: "Downloads" };
    },
    pause: async (transferId) => { open.delete(transferId); },
  };
  return { store, saved, begun };
}

/**
 * Two enrolled devices with the shipped file code and the published transfer.
 * Simulated: the OpenRTC link, whose messages cross as JSON and which can be cut.
 */
export async function linkedDevices(source: (device: "a" | "b") => Partial<FileSource> | undefined) {
  const names = ["a", "b"] as const;
  const identities = Object.fromEntries(await Promise.all(names.map(async (name) => [name, await createDeviceSigningIdentity(name)] as const)));
  const removed = new Set<string>();
  const { clients, segmentSizes } = pairedAvenues(FILE_BYTES_CHANNEL_DESCRIPTOR.id, ["peer-a", "peer-b"]);
  const link = { up: true };
  const channels = new Map<string, FilesChannel>();
  const deviceFor = async (peerId: string) => peerId.slice(-1);
  const devices = names.map((name, index) => {
    const kept = memoryStore();
    const own = source(name);
    const openBi = clients[index]!.channels.openBi.bind(clients[index]!.channels);
    (clients[index]!.channels as { openBi: unknown }).openBi = async (peer: string, id: string) => {
      if (!link.up) throw new Error("no route");
      return openBi(peer, id);
    };
    const files: DeviceFiles = new DeviceFiles({
      identity: () => identities[name], store: kept.store,
      link: () => ({ requestFiles: (device, message, options) => channel.request(device, message, options),
        sendFile: (peer, header, file, signal) => transfers.send(peer, header, file, signal) }),
      source: own && { key: async (device) => removed.has(device) ? undefined : identities[device]?.publicKey,
        answer: async () => { throw new Error("not in this test"); }, read: async () => { throw new Error("not in this test"); }, ...own },
    });
    const transfers = createFileTransfers(clients[index]!, { deviceFor, createSink: (header, sender) => files.createSink(header, sender),
      onProgress: (progress) => files.progress(progress), onError: () => undefined });
    const channel = new FilesChannel({ deviceFor, peerFor: async (device) => `peer-${device}`,
      sendTo: (peer, message) => {
        if (!link.up) throw new Error("no route");
        const crossed = JSON.parse(JSON.stringify(message));
        // The app traces a message it cannot handle.
        setImmediate(() => void channels.get(peer)?.accept(`peer-${name}`, crossed).catch(() => undefined));
      } }, (message, sender, peer) => files.answer(message, sender, peer));
    channels.set(`peer-${name}`, channel);
    return { files, channel, transfers, ...kept };
  });
  return { a: devices[0]!, b: devices[1]!, identities, removed, link, segmentSizes,
    close() { for (const device of devices) { device.channel.close(); device.transfers.close(); } } };
}
