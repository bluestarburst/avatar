import {
  ASSISTANT_CONVERSATION_WORKSPACE_PROTOCOL_VERSION,
  createDeviceEnrollmentRequest,
  createDeviceSigningIdentity,
  verifyDeviceEnrollmentResult,
  type DeviceEnrollmentResultPayload,
  type DeviceSigningIdentity,
  type SignedDeviceEnrollmentResult,
} from "@assistant/core/conversation";

export interface DesktopEnrolledHost {
  accountId: string;
  hostDeviceId: string;
  openRtcDeviceId?: string;
  hostSigningPublicKey: JsonWebKey;
  enrollmentEpoch: string;
  hostEpoch: string;
  workspaceProtocolVersions: string[];
  harnessAuthorityEpoch?: string;
  enrolledAt: string;
}

function decodeBase64Url(value: string): Uint8Array {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/")
    .padEnd(Math.ceil(value.length / 4) * 4, "=");
  const binary = atob(padded);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

export async function createDesktopClientEnrollmentRequest(
  hostDeviceId: string,
  identity: DeviceSigningIdentity,
  now = new Date(),
) {
  const signed = await createDeviceEnrollmentRequest(identity, hostDeviceId, { now });
  const payload = JSON.parse(
    new TextDecoder().decode(decodeBase64Url(signed.payload)),
  ) as { requestId: string };
  return {
    requestId: payload.requestId,
    request: {
      senderDeviceId: identity.deviceId,
      targetDeviceId: hostDeviceId,
      request: signed,
    },
  };
}

export async function loadOrCreateDesktopClientIdentity(
  deviceId: string,
  load: (deviceId: string) => Promise<DeviceSigningIdentity | null>,
  store: (identity: DeviceSigningIdentity) => Promise<boolean>,
): Promise<DeviceSigningIdentity> {
  const stored = await load(deviceId);
  if (stored) {
    if (stored.deviceId !== deviceId) {
      throw new Error("Stored device signing identity belongs to another durable device.");
    }
    return stored;
  }
  const created = await createDeviceSigningIdentity(deviceId);
  if (!await store(created)) {
    throw new Error("The desktop OS credential store is required for client enrollment.");
  }
  return created;
}

export async function verifyDesktopEnrollmentResult(input: {
  signed: SignedDeviceEnrollmentResult;
  requestId: string;
  hostDeviceId: string;
  localDeviceId: string;
  pinnedHostSigningPublicKey?: JsonWebKey;
}): Promise<DeviceEnrollmentResultPayload> {
  return verifyDeviceEnrollmentResult(input.signed, {
    expectedRequestId: input.requestId,
    expectedSenderDeviceId: input.hostDeviceId,
    expectedTargetDeviceId: input.localDeviceId,
    expectedHostSigningPublicKey: input.pinnedHostSigningPublicKey,
  });
}

export function enrolledHostFromVerifiedResult(input: {
  accountId: string;
  hostDeviceId: string;
  result: DeviceEnrollmentResultPayload;
}): DesktopEnrolledHost {
  if (!input.result.accepted) {
    throw new Error(input.result.message || "The host rejected desktop client enrollment.");
  }
  if (
    !input.result.hostSigningPublicKey
    || !input.result.enrollmentEpoch
    || !input.result.hostEpoch
    || !input.result.workspaceProtocolVersions?.includes(
      ASSISTANT_CONVERSATION_WORKSPACE_PROTOCOL_VERSION,
    )
  ) {
    throw new Error("The Assistant host does not support synchronized conversations.");
  }
  return {
    accountId: input.accountId,
    hostDeviceId: input.hostDeviceId,
    hostSigningPublicKey: input.result.hostSigningPublicKey,
    enrollmentEpoch: input.result.enrollmentEpoch,
    hostEpoch: input.result.hostEpoch,
    workspaceProtocolVersions: input.result.workspaceProtocolVersions,
    harnessAuthorityEpoch: input.result.harnessAuthorityEpoch,
    enrolledAt: input.result.decidedAt,
  };
}
