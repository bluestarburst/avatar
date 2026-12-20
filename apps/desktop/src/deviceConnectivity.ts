import type { BrowserMeshSnapshot, PairedDeviceRecord } from "@assistant/core/browser";

type DeviceRecord = BrowserMeshSnapshot["connectedDevices"][number];

/** How the mesh capability itself is doing; OpenRTC owns everything below it. */
export type DeviceMeshPhase = "off" | "starting" | "started" | "failed";

export type DevicePeerState = "connected" | "connecting" | "offline";

export interface DevicePeerView {
  deviceId: string;
  name: string;
  state: DevicePeerState;
  /** Reported by a live profile; unknown for peers that are offline now. */
  phone: boolean;
}

export type DeviceConnectivitySummary =
  | "connected"
  | "connecting"
  | "failed"
  | "solo"
  | "unavailable";

export interface DeviceConnectivity {
  summary: DeviceConnectivitySummary;
  /** Short text for the chat-page indicator. */
  label: string;
  localName: string;
  /** Expected and currently visible peers, by name. */
  peers: DevicePeerView[];
  connectedCount: number;
  /** A user-initiated retry can do something useful in this state. */
  canRetry: boolean;
  /** Startup failure text from the mesh owner, when it failed. */
  failure?: string;
}

export interface DeviceConnectivityInput {
  phase: DeviceMeshPhase;
  snapshot: Pick<BrowserMeshSnapshot, "localDevice" | "connectedDevices" | "conversationHostCandidates" | "accountDevices" | "meshStatus">;
  localName?: string;
  /** Devices this computer has authorized; revoked ones are skipped. */
  pairedDevices?: readonly PairedDeviceRecord[];
  failure?: string;
  /** False when the mesh owner says retrying the failed start cannot succeed. */
  retryable?: boolean;
}

/**
 * Derive the chat-page device view from projections other owners publish:
 * OpenRTC's settled routes (`connectedDevices`), its dialable presence
 * (`conversationHostCandidates`) and this computer's authorized-device roster. This keeps no connection state of its own.
 */
export function deriveDeviceConnectivity(input: DeviceConnectivityInput): DeviceConnectivity {
  const { phase, snapshot } = input;
  const localId = snapshot.localDevice.deviceId;
  const connected = new Map(snapshot.connectedDevices.map(device => [device.deviceId, device]));
  const candidates = new Map((snapshot.conversationHostCandidates ?? []).map(device => [device.deviceId, device]));
  const inventory = new Map((snapshot.accountDevices ?? []).map(device => [device.deviceId, device]));
  const aliases = new Map((snapshot.accountDevices ?? []).map(device => [device.openRtcDeviceId, device.deviceId]));

  const expected = new Set<string>();
  for (const device of input.pairedDevices ?? []) {
    if (!device.revokedAt) expected.add(aliases.get(device.deviceId) ?? device.deviceId);
  }
  for (const id of connected.keys()) expected.add(id);
  expected.delete(localId);

  const peers = [...expected].map((deviceId): DevicePeerView => {
    const record = connected.get(deviceId) ?? candidates.get(deviceId) ?? inventory.get(deviceId);
    // While capability activation is still in flight, peer dial has not started.
    // Do not paint expected devices as Connecting — that looked like OpenRTC was
    // dialing peers when the gateway handshake was still failing/retrying.
    const state: DevicePeerState = connected.has(deviceId)
      ? "connected"
      : phase === "started" && candidates.has(deviceId) ? "connecting"
      : "offline";
    const phone = record?.platform === "ios" || record?.platform === "android";
    return { deviceId, name: deviceName(record, deviceId, phone), state, phone };
  }).sort((a, b) => a.name.localeCompare(b.name));

  const connectedCount = peers.filter(peer => peer.state === "connected").length;
  const base = { localName: input.localName || snapshot.localDevice.displayName || "This computer", peers, connectedCount };

  if (phase === "failed") {
    return { ...base, summary: "failed", label: "Device sync unavailable", canRetry: input.retryable !== false, failure: input.failure || undefined };
  }
  if (phase === "off") {
    return { ...base, summary: "unavailable", label: "Device sync off", canRetry: false };
  }
  if (phase === "starting") return { ...base, summary: "connecting", label: "Starting device sync…", canRetry: false };
  // OpenRTC owns coordination retry. Avatar only shows its state; Retry
  // re-arms a parked owner through OpenRTC's reconnect().
  const mesh = snapshot.meshStatus;
  if (mesh?.state === "parked") {
    return { ...base, summary: "failed", label: "Device sync paused", canRetry: true, failure: meshFailureText(mesh.failure, true) };
  }
  if (mesh?.state === "retrying" && connectedCount === 0) {
    return { ...base, summary: "connecting", label: "Reconnecting device sync…", canRetry: false, failure: meshFailureText(mesh.failure, false) };
  }
  if (connectedCount > 0) {
    return { ...base, summary: "connected", label: `${connectedCount} ${connectedCount === 1 ? "device" : "devices"} connected`, canRetry: false };
  }
  return { ...base, summary: "solo", label: "No other devices connected", canRetry: false };
}

function meshFailureText(failure: NonNullable<BrowserMeshSnapshot["meshStatus"]>["failure"], parked: boolean): string {
  const detail = [failure?.httpStatus, failure?.code ?? failure?.reason].filter(Boolean).join(" ");
  const cause = failure?.httpStatus === 429 || failure?.httpStatus === 402
    ? "The device sync service asked this computer to wait"
    : "Device sync couldn't reach the service";
  const next = parked ? "Press Retry to try again." : "It will try again on its own.";
  return `${cause}${detail ? ` (${detail})` : ""}. ${next}`;
}

function deviceName(record: Pick<DeviceRecord, "displayName"> | undefined, deviceId: string, phone: boolean): string {
  const name = record?.displayName?.trim();
  if (name) return name;
  // A short ID distinguishes devices without a name in the account inventory.
  const kind = phone ? "Phone" : record ? "Computer" : "Device";
  const tag = deviceId.slice(0, 4);
  return tag ? `${kind} ${tag}` : kind;
}

export type DeviceToastEvent =
  | { kind: "sync-failed"; failure?: string; canRetry: boolean }
  | { kind: "sync-restored" }
  | { kind: "peer-connected"; deviceId: string; name: string }
  | { kind: "peer-disconnected"; deviceId: string; name: string };

/** Presentation grace before a change counts as settled (no connection retry). */
export function deviceToastGraceMs(stable: DeviceConnectivity | null): number {
  // Losing an established connection is reported quickly; a startup that has
  // not connected yet gets time for OpenRTC's first dial and admission.
  return stable?.summary === "connected" ? 4_000 : 20_000;
}

/**
 * Which toasts a settled transition should raise. `previous` is the last view
 * that stayed stable for the presentation grace period, so startup and brief
 * flaps never reach this function as transitions.
 */
export function deviceToastEvents(previous: DeviceConnectivity | null, next: DeviceConnectivity): DeviceToastEvent[] {
  if (!previous) return [];
  const events: DeviceToastEvent[] = [];
  if (next.summary === "failed" && previous.summary !== "failed") events.push({ kind: "sync-failed", failure: next.failure, canRetry: next.canRetry });
  if (previous.summary === "failed" && next.summary !== "failed" && next.summary !== "connecting") events.push({ kind: "sync-restored" });
  if (next.summary === "failed" || previous.summary === "failed") return events;
  // Peers arriving while this computer's sync is still starting are not news.
  if (previous.summary === "connecting" || previous.summary === "unavailable") return events;
  const before = new Map(previous.peers.map(peer => [peer.deviceId, peer]));
  for (const peer of next.peers) {
    const was = before.get(peer.deviceId)?.state;
    if (peer.state === "connected" && was !== "connected") events.push({ kind: "peer-connected", deviceId: peer.deviceId, name: peer.name });
    if (peer.state !== "connected" && was === "connected") events.push({ kind: "peer-disconnected", deviceId: peer.deviceId, name: peer.name });
  }
  for (const [deviceId, peer] of before) {
    if (peer.state === "connected" && !next.peers.some(item => item.deviceId === deviceId)) {
      events.push({ kind: "peer-disconnected", deviceId, name: peer.name });
    }
  }
  return events;
}
