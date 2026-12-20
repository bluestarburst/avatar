import { describe, expect, it, vi } from "vitest";
import {
  createDeviceEnrollmentRequest,
  createDeviceSigningIdentity,
  verifyDeviceEnrollmentResult,
} from "@assistant/core/browser";
import {
  desktopsToEnroll,
  enrollUserScopedDevice,
  loadOrCreateHostDeviceIdentity,
  refreshPairingEpochs,
} from "../src/deviceEnrollmentHost.js";

const now = new Date("2026-08-08T12:00:00.000Z");

describe("desktop same-account device enrollment", () => {
  it("requires durable native identity persistence", async () => {
    await expect(loadOrCreateHostDeviceIdentity("desktop-1", {
      load: vi.fn(async () => null),
      store: vi.fn(async () => false),
    })).rejects.toThrow("credential store");
  });

  it("authorizes the admitted signed device and keeps retries idempotent", async () => {
    const host = await createDeviceSigningIdentity("desktop-1");
    const client = await createDeviceSigningIdentity("mobile-1");
    const signed = await createDeviceEnrollmentRequest(client, host.deviceId, {
      requestId: "request-1",
      now,
    });
    const first = await enrollUserScopedDevice({
      request: {
        senderDeviceId: client.deviceId,
        targetDeviceId: host.deviceId,
        request: signed,
      },
      identity: host,
      hostEpoch: "host-epoch-1",
      now,
    });
    const retry = await enrollUserScopedDevice({
      request: {
        senderDeviceId: client.deviceId,
        targetDeviceId: host.deviceId,
        request: signed,
      },
      identity: host,
      hostEpoch: "host-epoch-1",
      current: first.record,
      now,
    });
    expect(retry.record.pairingEpoch).toBe(first.record.pairingEpoch);
    expect(first).toMatchObject({
      requestId: "request-1",
      enrollmentEpoch: first.record.pairingEpoch,
    });
    await expect(verifyDeviceEnrollmentResult(first.response.result, {
      expectedRequestId: "request-1",
      expectedSenderDeviceId: host.deviceId,
      expectedTargetDeviceId: client.deviceId,
      now,
    })).resolves.toMatchObject({ accepted: true });
  });

  it("gives a computer replaced by history recovery the same epoch on both sides", async () => {
    const previous = await createDeviceSigningIdentity("pc-old");
    const pc = await createDeviceSigningIdentity("pc-new");
    const mac = await createDeviceSigningIdentity("mac");
    const enroll = async (client: typeof mac, host: typeof mac, current?: Awaited<ReturnType<typeof enrollUserScopedDevice>>["record"]) =>
      (await enrollUserScopedDevice({
        request: {
          senderDeviceId: client.deviceId,
          targetDeviceId: host.deviceId,
          request: await createDeviceEnrollmentRequest(client, host.deviceId, { now }),
        },
        identity: host, hostEpoch: "host-epoch-1", current, now,
      })).record;
    const before = await enroll(mac, previous);
    // Recovery rebinds the stored pairing to the new host id and keeps its epoch.
    const onPc = await enroll(mac, pc, { ...before, hostDeviceId: pc.deviceId });
    const onMac = await enroll(pc, mac);
    expect(onPc.pairingEpoch).toBe(onMac.pairingEpoch);
    expect(onPc.pairingEpoch).not.toBe(before.pairingEpoch);
    expect(onPc.pairedAt).toBe(before.pairedAt);

    // Already paired desktops never enroll again, so startup corrects the rows.
    const moved = { ...before, hostDeviceId: pc.deviceId };
    const revoked = { ...moved, deviceId: "phone", revokedAt: now.toISOString() };
    const store = vi.fn(async () => true);
    const refreshed = await refreshPairingEpochs(pc, [moved, revoked], store);
    expect(refreshed).toEqual([{ ...moved, pairingEpoch: onMac.pairingEpoch }, revoked]);
    expect(store).toHaveBeenCalledTimes(1);
    await refreshPairingEpochs(pc, refreshed, store);
    expect(store).toHaveBeenCalledTimes(1);
  });

  it("rejects a wrapper sender that differs from the protected route identity", async () => {
    const host = await createDeviceSigningIdentity("desktop-1");
    const client = await createDeviceSigningIdentity("mobile-1");
    const signed = await createDeviceEnrollmentRequest(client, host.deviceId, { now });
    await expect(enrollUserScopedDevice({
      request: {
        senderDeviceId: "spoofed-mobile",
        targetDeviceId: host.deviceId,
        request: signed,
      },
      identity: host,
      hostEpoch: "host-epoch-1",
      now,
    })).rejects.toThrow("admitted OpenRTC device");
  });

  it("keeps an explicitly revoked same-account device denied", async () => {
    const host = await createDeviceSigningIdentity("desktop-1");
    const client = await createDeviceSigningIdentity("mobile-1");
    const signed = await createDeviceEnrollmentRequest(client, host.deviceId, { now });
    await expect(enrollUserScopedDevice({
      request: {
        senderDeviceId: client.deviceId,
        targetDeviceId: host.deviceId,
        request: signed,
      },
      identity: host,
      hostEpoch: "host-epoch-1",
      current: {
        deviceId: client.deviceId,
        hostDeviceId: host.deviceId,
        signingPublicKey: JSON.stringify(client.publicKey),
        pairingEpoch: "revoked-enrollment",
        pairedAt: now.toISOString(),
        revokedAt: now.toISOString(),
      },
      now,
    })).rejects.toThrow("access was revoked");
  });
});

describe("re-enrolling a removed desktop", () => {
  const mac = {
    deviceId: "mac", displayName: "MacBook", platform: "darwin", arch: "arm64", hostname: "mac", trust: "paired",
    lastSeenAt: "", capabilities: [{
      id: "assistant.conversation.v1", label: "Assistant conversation host", kind: "host", permissions: ["read", "write"],
      source: "openrtc", observedAt: "", staleAfterMs: 60_000,
    }],
  } as const;

  it("enrolls a desktop whose pairing was removed while offline as soon as it connects again", () => {
    const paired = [{ deviceId: "mac" }];
    expect(desktopsToEnroll([mac], paired, "pc")).toEqual([]);
    // Removed while offline: no pairing and no route, so nothing to do yet.
    expect(desktopsToEnroll([], [], "pc")).toEqual([]);
    // It comes back online: the next connected snapshot enrolls it again.
    expect(desktopsToEnroll([mac], [], "pc")).toEqual(["mac"]);
    expect(desktopsToEnroll([{ ...mac, deviceId: "pc" }, { ...mac, capabilities: [] }], [], "pc")).toEqual([]);
    expect(desktopsToEnroll([mac], [], "pc", ["mac"])).toEqual([]);
  });
});
