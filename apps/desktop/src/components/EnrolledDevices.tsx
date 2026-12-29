import type { BrowserMeshSnapshot, PairedDeviceRecord } from "@assistant/core/browser";
import { accountDeviceDetail, type AccountDeviceRow } from "@assistant/ui";
import { DeviceAccessPanel, type DeviceAccessRow } from "./DeviceAccessPanel.js";

/**
 * Every enrolled device, equally. A desktop differs from a phone
 * only in being able to execute; nothing here chooses a "chat computer".
 *
 * The cloud account ledger (and local durable id) is the source of truth for
 * which devices exist. OpenRTC presence may still advertise historical
 * installation identities after recovery or reinstall; those offline unpaired
 * ghosts are not listed.
 */
export function EnrolledDevices({
  localDeviceId,
  localName,
  snapshot,
  pairedDevices = [],
  account,
  hostReady = true,
  startupFailure,
  forked = [],
  forgotten = [],
  onRevoke,
  onRestore,
  onRemove,
}: {
  localDeviceId?: string;
  localName?: string;
  snapshot?: BrowserMeshSnapshot;
  pairedDevices?: PairedDeviceRecord[];
  /**
   * The hosted account ledger. Its devices are always listed; offline unpaired
   * OpenRTC presence entries outside it are hidden.
   */
  account?: {
    devices: readonly AccountDeviceRow[];
    removedDevices: readonly (AccountDeviceRow & { removedAt: string })[];
    notice?: string;
    onRemove(deviceId: string): Promise<void>;
    onRestore(deviceId: string): Promise<void>;
  };
  hostReady?: boolean;
  startupFailure?: string;
  /** Roster devices whose signed history forked. */
  forked?: readonly { deviceId: string; displayName: string; revoked: boolean }[];
  /** Devices forgotten on this computer because no ledger lists them. Hidden while offline; they return when they connect. */
  forgotten?: readonly string[];
  onRevoke?(deviceId: string): Promise<void>;
  onRestore?(deviceId: string, expectedRevokedAt: string): Promise<void>;
  onRemove?(deviceId: string): Promise<void>;
}) {
  const selfId = localDeviceId ?? snapshot?.localDevice.deviceId;
  const inventory = new Map((snapshot?.accountDevices ?? []).map(device => [device.deviceId, device]));
  const connected = new Map((snapshot?.connectedDevices ?? []).map(device => [device.deviceId, device]));
  const aliases = new Map((snapshot?.accountDevices ?? []).map(device => [device.openRtcDeviceId, device.deviceId]));
  const accessById = new Map<string, PairedDeviceRecord>();
  for (const access of pairedDevices) {
    const id = aliases.get(access.deviceId) ?? access.deviceId;
    if (!accessById.has(id) || id === access.deviceId) accessById.set(id, access);
  }
  // An empty ledger is one that failed to load: it always holds this computer.
  const ledger = account?.devices.length ? new Map(account.devices.map(device => [device.deviceId, device])) : null;
  const inLedger = (id: string, openRtcDeviceId?: string) =>
    Boolean(ledger?.has(id) || (openRtcDeviceId !== undefined && ledger?.has(openRtcDeviceId)));
  // Cloud ledger is the durable allowlist. Until it loads, keep the full
  // presence inventory so offline devices stay removable. Once it loads, hide
  // offline unpaired OpenRTC ghosts from recovery/reinstall cutovers.
  const ids = new Set<string>([...connected.keys(), ...accessById.keys()]);
  for (const [id, device] of inventory) {
    if (!ledger || device.online || inLedger(id, device.openRtcDeviceId)) ids.add(id);
  }
  if (ledger) {
    for (const id of [...ids]) {
      if (connected.has(id)) continue;
      const presence = inventory.get(id);
      if (presence?.online || inLedger(id, presence?.openRtcDeviceId)) continue;
      if (accessById.has(id) && inLedger(id, accessById.get(id)?.deviceId)) continue;
      // Offline and not on the account ledger: a superseded installation identity.
      ids.delete(id);
    }
  }
  // A ledger device OpenRTC no longer shows still belongs to the account.
  for (const id of ledger?.keys() ?? []) ids.add(aliases.get(id) ?? id);
  if (selfId) ids.delete(selfId);
  const hidden = new Set(forgotten);
  for (const id of ids) {
    const presence = inventory.get(id);
    const removed = hidden.has(id) || (presence !== undefined && hidden.has(presence.openRtcDeviceId));
    if (removed && !inLedger(id, presence?.openRtcDeviceId) && !connected.has(id) && !presence?.online && !accessById.has(id)) ids.delete(id);
  }
  const remoteRows = [...ids].map((id): DeviceAccessRow => {
    const presence = inventory.get(id);
    const live = connected.get(id);
    const listed = ledger?.get(id) ?? (presence && ledger?.get(presence.openRtcDeviceId));
    const displayName = live?.displayName || presence?.displayName || listed?.name;
    const name = displayName && displayName !== id && displayName !== presence?.openRtcDeviceId
      ? displayName : `Device ${id.slice(0, 8)}`;
    const platform = live?.platform ?? presence?.platform ?? listed?.platform;
    return {
      id, name, phone: platform === "ios" || platform === "android",
      state: live ? "Connected" : presence?.online ? "Online" : hostReady && snapshot?.accountDevices ? "Offline" : "Unknown",
      access: accessById.get(id),
      detail: listed && !live && !presence?.online ? accountDeviceDetail(listed) : undefined,
      accountId: listed?.deviceId,
    };
  }).sort((a, b) => a.name.localeCompare(b.name));
  const selfName = localName || snapshot?.localDevice.displayName || "This computer";
  const devices: DeviceAccessRow[] = [{
    id: selfId ?? "this-computer",
    name: selfName,
    local: selfName !== "This computer",
  }, ...remoteRows];
  // A device with no access left to revoke, such as a retired identity, needs nothing from the user.
  const notices = forked.flatMap(device => {
    if (device.revoked) return [];
    if (device.deviceId === selfId) return ["This computer's history was restored or forked and is recovering automatically."];
    const access = accessById.get(aliases.get(device.deviceId) ?? device.deviceId);
    return access && !access.revokedAt
      ? [`History from ${device.displayName} forked and will recover automatically the next time it connects.`] : [];
  });
  return <DeviceAccessPanel hostReady={hostReady} startupFailure={startupFailure}
    notices={account?.notice ? [account.notice, ...notices] : notices} account={account} localDeviceId={selfId}
    devices={devices} onRevoke={onRevoke} onRestore={onRestore} onRemove={onRemove} />;
}
