import type { BrowserFilesHandlers } from "@assistant/core/browser";
import type { DeviceSigningIdentity, PairedDeviceRecord } from "@assistant/core/conversation";
import { FilesChannel } from "../../../../packages/core/src/files/channel.js";
import { FILE_BYTES_CHANNEL_DESCRIPTOR, type SignedFileRequest } from "../../../../packages/core/src/files/protocol.js";
import { createFileTransfers } from "../../../../packages/core/src/files/transfer.js";
import { sha256 } from "../../../../packages/core/tests/support/linked-devices.js";
import { pairedAvenues } from "../../../../packages/core/tests/support/paired-transfer.js";
import { createDesktopDeviceFiles } from "../../../desktop/src/deviceFiles.js";

/** A computer's files as its Rust side answers for them. */
export interface ComputerFiles { files: Map<string, { name: string; bytes: Uint8Array }>; searchOn: boolean; asked: string[] }

/**
 * The phone's and a computer's shipped file code over the published transfer.
 * Simulated: the OpenRTC link, and the Rust commands, which have their own tests.
 */
export function linkPhoneFiles(options: { phone: string; computer: string; handlers: BrowserFilesHandlers; identity: DeviceSigningIdentity;
  paired(deviceId: string): Promise<PairedDeviceRecord | null>; connected(): boolean; shared: ComputerFiles }) {
  const { phone, computer, shared } = options;
  const { clients } = pairedAvenues(FILE_BYTES_CHANNEL_DESCRIPTOR.id, [phone, computer]);
  const route = () => { if (!options.connected()) throw new Error(`${computer} is not currently routable.`); };
  const invoke = async (command: string, args: { device: string; id: string; offset: number; length: number; request: { do: string; id: string } }) => {
    if (!shared.searchOn) throw "File search is off on this computer.";
    const file = shared.files.get(command.endsWith("_read") ? args.id : args.request.id);
    if (!file) throw "This file is no longer available.";
    if (command.endsWith("_read")) return file.bytes.slice(args.offset, args.offset + args.length).buffer;
    shared.asked.push(`${args.device} ${args.request.do}`);
    return args.request.do === "offer" ? { name: file.name, size: file.bytes.length, sha256: sha256(file.bytes) } : { excerpt: file.name };
  };
  const own = createDesktopDeviceFiles({ identity: () => options.identity, paired: options.paired, invoke: invoke as never,
    link: () => ({ requestFiles: (device, message, limits) => channels[1]!.request(device, message, limits),
      sendFile: (peer, header, source, signal) => transfers[1]!.send(peer, header, source, signal) }) });
  const ends = [{ name: phone, other: 1, files: options.handlers }, { name: computer, other: 0, files: own }];
  const channels = ends.map(({ name, other, files }) => new FilesChannel({ deviceFor: async peer => peer, peerFor: async device => device,
    sendTo: (_peer, message) => {
      route();
      const crossed = JSON.parse(JSON.stringify(message));
      setImmediate(() => void channels[other]!.accept(name, crossed).catch(() => undefined));
    } }, (message, sender, peer) => files.answer(message, sender, peer)));
  const transfers = ends.map(({ files }, index) => createFileTransfers(clients[index]!, { deviceFor: async peer => peer,
    createSink: (header, sender) => files.createSink(header, sender), onProgress: progress => files.progress(progress), onError: () => undefined }));
  return {
    request: (message: SignedFileRequest, limits: { limitMs?: number; signal?: AbortSignal }) => channels[0]!.request(computer, message, limits),
    close() { for (const end of [...channels, ...transfers]) end.close(); },
  };
}
