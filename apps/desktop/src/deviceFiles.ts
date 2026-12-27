import { DeviceFiles, nativeFileStore, type BrowserMeshSnapshot, type FilesLink, type PairedDeviceRecord } from "@assistant/core/browser";
import type { DeviceSigningIdentity } from "@assistant/core/conversation";
import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { deriveDeviceConnectivity } from "./deviceConnectivity.js";

type Invoke = typeof tauriInvoke;
type Snapshot = Pick<BrowserMeshSnapshot, "localDevice" | "connectedDevices" | "conversationHostCandidates" | "accountDevices" | "meshStatus">;

/** This computer's files for the person's other devices, and theirs for this one. */
export function createDesktopDeviceFiles(options: {
  link(): FilesLink | null | undefined;
  identity(): DeviceSigningIdentity | null | undefined;
  paired(deviceId: string): Promise<PairedDeviceRecord | null>;
  invoke?: Invoke;
}): DeviceFiles {
  const invoke = options.invoke ?? tauriInvoke;
  return new DeviceFiles({
    link: options.link, identity: options.identity,
    store: nativeFileStore(invoke, { receive: "assistant_desktop_files_receive", write: "assistant_desktop_files_write" }),
    source: {
      async key(deviceId) {
        const record = await options.paired(deviceId);
        return record && !record.revokedAt ? JSON.parse(record.signingPublicKey) as JsonWebKey : undefined;
      },
      answer: (device, request) => invoke("assistant_desktop_files_answer", { device, request }),
      read: async (device, id, offset, length) => new Uint8Array(await invoke<ArrayBuffer>("assistant_desktop_files_read", { device, id, offset, length })),
    },
  });
}

/** The enrolled devices of the account by name, offline ones too, for "on my laptop" and "not searched". */
export function enrolledFileDevices(snapshot: Snapshot, paired: readonly PairedDeviceRecord[]) {
  const alias = new Map((snapshot.accountDevices ?? []).map((device) => [device.openRtcDeviceId, device.deviceId]));
  const enrolled = new Set(paired.filter((device) => !device.revokedAt).map((device) => alias.get(device.deviceId) ?? device.deviceId));
  return deriveDeviceConnectivity({ phase: "started", snapshot, pairedDevices: paired }).peers
    .filter((peer) => enrolled.has(peer.deviceId))
    .map((peer) => ({ deviceId: peer.deviceId, name: peer.name, connected: peer.state === "connected", phone: peer.phone }));
}

export const openReceivedFile = (transfer: string, inFolder: boolean) => tauriInvoke<void>("assistant_desktop_files_open_received", { transfer, inFolder });
