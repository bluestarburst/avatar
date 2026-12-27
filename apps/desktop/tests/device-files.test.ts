import { describe, expect, it } from "vitest";
import type { PairedDeviceRecord } from "@assistant/core/conversation";
import { enrolledFileDevices } from "../src/deviceFiles.js";

const device = (deviceId: string, displayName: string, platform: "browser" | "ios" = "browser") => ({
  deviceId, displayName, platform, arch: "", hostname: deviceId, trust: "paired" as const, lastSeenAt: "2026-12-24T00:00:00.000Z", capabilities: [] });
const paired = (deviceId: string, revokedAt?: string) => ({ deviceId, hostDeviceId: "desk", signingPublicKey: "{}", pairingEpoch: "1", pairedAt: "2026-12-24T00:00:00.000Z", revokedAt }) as PairedDeviceRecord;

describe("the devices file search can ask", () => {
  it("lists the enrolled ones by name, offline ones too, and no others", () => {
    const [mac, phone, attic, removed, stranger] = [device("mac", "MacBook Air"), device("phone", "iPhone", "ios"), device("attic", "Attic PC"), device("old", "Old laptop"), device("new", "New PC")];
    const account = [mac, phone, attic, removed, stranger].map((one) => ({ ...one, openRtcDeviceId: `rtc-${one.deviceId}` }));
    const found = enrolledFileDevices({ localDevice: device("desk", "DESK"), connectedDevices: [mac, removed, stranger], conversationHostCandidates: [], accountDevices: account as never },
      [paired("mac"), paired("phone"), paired("rtc-attic"), paired("old", "2026-12-24T01:00:00.000Z")]);
    expect(found).toEqual([
      { deviceId: "attic", name: "Attic PC", connected: false, phone: false },
      { deviceId: "phone", name: "iPhone", connected: false, phone: true },
      { deviceId: "mac", name: "MacBook Air", connected: true, phone: false },
    ]);
  });
});
