import { describe, expect, it } from "vitest";
import {
  authorizedDeviceRecordFromEnrollment,
  createDeviceEnrollmentRequest,
  createDeviceEnrollmentResult,
  verifyDeviceEnrollmentRequest,
  verifyDeviceEnrollmentResult,
} from "../src/conversation/deviceEnrollment.js";
import { createPairingIdentity } from "../src/conversation/deviceIdentity.js";
import { ASSISTANT_CONVERSATION_WORKSPACE_PROTOCOL_VERSION } from "../src/conversation/workspaceProtocol.js";

const now = new Date("2026-08-08T12:00:00.000Z");

describe("same-account device enrollment", () => {
  it("binds a signed client identity to the protected OpenRTC route", async () => {
    const client = await createPairingIdentity("mobile-1");
    const signed = await createDeviceEnrollmentRequest(client, "desktop-1", {
      requestId: "request-1",
      now,
    });
    const request = await verifyDeviceEnrollmentRequest(signed, {
      expectedSenderDeviceId: "mobile-1",
      expectedTargetDeviceId: "desktop-1",
      now,
    });
    expect(authorizedDeviceRecordFromEnrollment(
      request,
      "desktop-1",
      "enrollment-1",
      now.toISOString(),
    )).toMatchObject({
      deviceId: "mobile-1",
      hostDeviceId: "desktop-1",
      pairingEpoch: "enrollment-1",
    });
  });

  it("rejects sender spoofing, stale requests, and tampering", async () => {
    const client = await createPairingIdentity("mobile-1");
    const signed = await createDeviceEnrollmentRequest(client, "desktop-1", { now });
    await expect(verifyDeviceEnrollmentRequest(signed, {
      expectedSenderDeviceId: "mobile-attacker",
      expectedTargetDeviceId: "desktop-1",
      now,
    })).rejects.toThrow("admitted OpenRTC device");
    await expect(verifyDeviceEnrollmentRequest(signed, {
      now: new Date(now.getTime() + 6 * 60_000),
    })).rejects.toThrow("time window");
    await expect(verifyDeviceEnrollmentRequest({
      ...signed,
      signature: `${signed.signature[0] === "A" ? "B" : "A"}${signed.signature.slice(1)}`,
    }, { now })).rejects.toThrow("signature");
  });

  it("pins the signed host result and required workspace epochs", async () => {
    const host = await createPairingIdentity("desktop-1");
    const otherHost = await createPairingIdentity("desktop-1");
    const signed = await createDeviceEnrollmentResult(host, {
      requestId: "request-1",
      targetDeviceId: "mobile-1",
      accepted: true,
      message: "This signed-in device is ready.",
      enrollmentEpoch: "enrollment-1",
      hostEpoch: "host-1",
      workspaceProtocolVersions: [ASSISTANT_CONVERSATION_WORKSPACE_PROTOCOL_VERSION],
      now,
    });
    await expect(verifyDeviceEnrollmentResult(signed, {
      expectedRequestId: "request-1",
      expectedSenderDeviceId: "desktop-1",
      expectedTargetDeviceId: "mobile-1",
      expectedHostSigningPublicKey: host.publicKey,
      now,
    })).resolves.toMatchObject({ accepted: true, enrollmentEpoch: "enrollment-1" });
    await expect(verifyDeviceEnrollmentResult(signed, {
      expectedHostSigningPublicKey: otherHost.publicKey,
      now,
    })).rejects.toThrow("pinned host identity");
  });
});
