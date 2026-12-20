// @vitest-environment happy-dom

import { describe, expect, it } from "vitest";
import {
  deriveDeviceConnectivity,
  deviceToastEvents,
  type DeviceConnectivity,
  type DeviceConnectivityInput,
} from "../src/deviceConnectivity.js";

const local = device("desktop-mac", "MacBook Pro");
const windows = device("desktop-win", "Windows PC");
const phone = device("mobile-1", "iPhone");

function device(deviceId: string, displayName: string) {
  return { deviceId, displayName, platform: "darwin" as const, arch: "arm64", hostname: deviceId, trust: "paired" as const, lastSeenAt: "2026-11-27T00:00:00.000Z", capabilities: [] };
}

function view(overrides: Partial<DeviceConnectivityInput> = {}): DeviceConnectivity {
  return deriveDeviceConnectivity({
    phase: "started",
    snapshot: { localDevice: local, connectedDevices: [], conversationHostCandidates: [] },
    ...overrides,
  });
}

describe("device connectivity view", () => {
  it("counts connected peers and reports this computer's sync state", () => {
    expect(view({ snapshot: { localDevice: local, connectedDevices: [windows], conversationHostCandidates: [] } }))
      .toMatchObject({ summary: "connected", label: "1 device connected", connectedCount: 1 });
    expect(view({ phase: "starting" })).toMatchObject({ summary: "connecting", label: "Starting device sync…", canRetry: false });
    expect(view()).toMatchObject({ summary: "solo", label: "No other devices connected", canRetry: false });
  });

  it("does not paint expected peers as Connecting before capability activation finishes", () => {
    const starting = deriveDeviceConnectivity({
      phase: "starting",
      snapshot: {
        localDevice: local,
        connectedDevices: [],
        conversationHostCandidates: [],
        accountDevices: [{
          deviceId: phone.deviceId, openRtcDeviceId: phone.deviceId,
          displayName: phone.displayName, platform: "ios", online: false,
        }],
      },
      pairedDevices: [
        { deviceId: phone.deviceId, hostDeviceId: local.deviceId, signingPublicKey: "{}", pairingEpoch: "a", pairedAt: "2026-11-01T00:00:00.000Z" },
      ],
    });
    expect(starting.peers.map(peer => [peer.name, peer.state])).toEqual([["iPhone", "offline"]]);
  });

  it("puts a failed mesh start ahead of peer state and keeps the owner's failure text", () => {
    expect(view({ phase: "failed", failure: "Grant denied" }))
      .toMatchObject({ summary: "failed", label: "Device sync unavailable", canRetry: true, failure: "Grant denied" });
    expect(view({ phase: "failed", retryable: false })).toMatchObject({ summary: "failed", canRetry: false });
  });

  it("shows OpenRTC's own retry and park state, offering Retry only once OpenRTC parks", () => {
    const failure = { stage: "connect" as const, httpStatus: 429, code: "app-rate-limited", retryable: true, terminal: false, attempt: 2, maxAttempts: 6, avenue: { kind: "user" as const, id: "u" } };
    const snapshot = (state: "retrying" | "parked", connectedDevices = [] as typeof local[]) =>
      ({ localDevice: local, connectedDevices, conversationHostCandidates: [], meshStatus: { state, failure } });
    expect(view({ snapshot: snapshot("retrying") })).toMatchObject({
      summary: "connecting", label: "Reconnecting device sync…", canRetry: false,
      failure: "The device sync service asked this computer to wait (429 app-rate-limited). It will try again on its own.",
    });
    expect(view({ snapshot: snapshot("parked") })).toMatchObject({
      summary: "failed", label: "Device sync paused", canRetry: true,
      failure: "The device sync service asked this computer to wait (429 app-rate-limited). Press Retry to try again.",
    });
    expect(view({ snapshot: snapshot("retrying", [windows]) })).toMatchObject({ summary: "connected" });
  });

  it("keeps computer names when a paired peer has no live route and skips revoked devices", () => {
    const result = deriveDeviceConnectivity({
      phase: "started",
      localName: windows.displayName,
      snapshot: {
        localDevice: { ...windows, displayName: "This desktop" },
        connectedDevices: [phone],
        conversationHostCandidates: [],
        accountDevices: [{
          deviceId: local.deviceId, openRtcDeviceId: "mac-installation",
          displayName: local.displayName, platform: local.platform, online: false,
        }],
      },
      pairedDevices: [
        { deviceId: phone.deviceId, hostDeviceId: windows.deviceId, signingPublicKey: "{}", pairingEpoch: "a", pairedAt: "2026-11-01T00:00:00.000Z" },
        { deviceId: "mac-installation", hostDeviceId: windows.deviceId, signingPublicKey: "{}", pairingEpoch: "b", pairedAt: "2026-11-01T00:00:00.000Z" },
        { deviceId: "mobile-old", hostDeviceId: windows.deviceId, signingPublicKey: "{}", pairingEpoch: "c", pairedAt: "2026-11-01T00:00:00.000Z", revokedAt: "2026-11-02T00:00:00.000Z" },
        { deviceId: windows.deviceId, hostDeviceId: windows.deviceId, signingPublicKey: "{}", pairingEpoch: "d", pairedAt: "2026-11-01T00:00:00.000Z" },
      ],
    });
    expect(result).toMatchObject({ summary: "connected", label: "1 device connected", connectedCount: 1, localName: "Windows PC" });
    expect(result.peers.map(peer => [peer.name, peer.state])).toEqual([["iPhone", "connected"], ["MacBook Pro", "offline"]]);
  });
});

describe("device toast transitions", () => {
  it("does not announce peers that connect while sync is starting", () => {
    const base = { snapshot: { localDevice: windows, connectedDevices: [phone], conversationHostCandidates: [] } };
    const starting = view({ ...base, phase: "starting" });
    const started = view({ ...base, phase: "started" });
    const alone = view({ ...base, phase: "started", snapshot: { ...base.snapshot, connectedDevices: [] } });
    expect(deviceToastEvents(starting, started)).toEqual([]);
    expect(deviceToastEvents(started, alone)).toEqual([{ kind: "peer-disconnected", deviceId: phone.deviceId, name: "iPhone" }]);
  });
});
