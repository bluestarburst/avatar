import {
  ASSISTANT_CONVERSATION_WORKSPACE_PROTOCOL_VERSION,
  authorizedDeviceRecordFromEnrollment,
  createDeviceEnrollmentResult,
  createDeviceSigningIdentity,
  verifyDeviceEnrollmentRequest,
  type AuthorizedDeviceRecord,
  type BrowserMeshSnapshot,
  type ConversationDeviceEnrollmentRequest,
  type ConversationDeviceEnrollmentResult,
  type DeviceSigningIdentity,
  type PairedDeviceRecord,
} from "@assistant/core/browser";
import { conversationWorkspaceValueDigest } from "@assistant/core/conversation";

export interface DeviceIdentityPersistence {
  load(deviceId: string): Promise<DeviceSigningIdentity | null>;
  store(identity: DeviceSigningIdentity): Promise<boolean>;
}

export async function loadOrCreateHostDeviceIdentity(
  deviceId: string,
  persistence: DeviceIdentityPersistence,
): Promise<DeviceSigningIdentity> {
  const stored = await persistence.load(deviceId);
  if (stored) return stored;
  const created = await createDeviceSigningIdentity(deviceId);
  if (!await persistence.store(created)) {
    throw new Error("The desktop OS credential store is required to authorize signed-in devices.");
  }
  return created;
}

const DEVICE_ACCESS_REVOKED = "Device access was revoked. On the host, open Devices and choose Allow access again.";

/** The pairing rows. The native store keeps a device the account revoked as revoked, whatever is stored for it. */
export interface PairedDeviceRepository {
  get(deviceId: string): Promise<PairedDeviceRecord | null>;
  store(record: PairedDeviceRecord): Promise<boolean>;
}

/** Enroll a signed-in device that asked for it and save its pairing. Throws the reason it is refused. */
export async function admitUserScopedDevice(
  input: Omit<Parameters<typeof enrollUserScopedDevice>[0], "current">,
  devices: PairedDeviceRepository,
): ReturnType<typeof enrollUserScopedDevice> {
  const enrolled = await enrollUserScopedDevice({ ...input, current: await devices.get(input.request.senderDeviceId) });
  if (!await devices.store(enrolled.record)) {
    throw new Error("The durable device authorization repository is unavailable.");
  }
  if ((await devices.get(enrolled.record.deviceId))?.revokedAt) throw new Error(DEVICE_ACCESS_REVOKED);
  return enrolled;
}

export async function enrollUserScopedDevice(input: {
  request: ConversationDeviceEnrollmentRequest;
  identity: DeviceSigningIdentity;
  hostEpoch: string;
  harnessAuthorityEpoch?: string;
  current?: AuthorizedDeviceRecord | null;
  now?: Date;
}): Promise<{
  record: AuthorizedDeviceRecord;
  response: ConversationDeviceEnrollmentResult;
  requestId: string;
  enrollmentEpoch: string;
}> {
  const now = input.now ?? new Date();
  const request = await verifyDeviceEnrollmentRequest(input.request.request, {
    expectedSenderDeviceId: input.request.senderDeviceId,
    expectedTargetDeviceId: input.identity.deviceId,
    now,
  });
  if (input.request.targetDeviceId !== input.identity.deviceId) {
    throw new Error("Device enrollment request targets another host.");
  }
  if (request.targetDeviceId !== input.request.targetDeviceId) {
    throw new Error("Device enrollment wrapper does not match its signed target.");
  }
  if (input.current?.revokedAt) {
    throw new Error(DEVICE_ACCESS_REVOKED);
  }
  const current = input.current;
  const enrollmentEpoch = await derivePairingEpoch(request.clientSigningPublicKey, input.identity.publicKey);
  const enrolledAt = current?.pairedAt ?? now.toISOString();
  const record = authorizedDeviceRecordFromEnrollment(
    request,
    input.identity.deviceId,
    enrollmentEpoch,
    enrolledAt,
  );
  const result = await createDeviceEnrollmentResult(input.identity, {
    requestId: request.requestId,
    targetDeviceId: request.senderDeviceId,
    accepted: true,
    message: "Signed-in device connected.",
    enrollmentEpoch,
    hostEpoch: input.hostEpoch,
    harnessAuthorityEpoch: input.harnessAuthorityEpoch ?? `authority-${input.identity.deviceId}`,
    workspaceProtocolVersions: [ASSISTANT_CONVERSATION_WORKSPACE_PROTOCOL_VERSION],
    now,
  });
  return {
    record,
    response: {
      senderDeviceId: input.identity.deviceId,
      targetDeviceId: request.senderDeviceId,
      result,
    },
    requestId: request.requestId,
    enrollmentEpoch,
  };
}

export async function rejectUserScopedDeviceEnrollment(input: {
  request: ConversationDeviceEnrollmentRequest;
  identity: DeviceSigningIdentity;
  message: string;
  now?: Date;
}): Promise<ConversationDeviceEnrollmentResult> {
  let requestId = "invalid-enrollment-request";
  try {
    requestId = (await verifyDeviceEnrollmentRequest(input.request.request, {
      expectedSenderDeviceId: input.request.senderDeviceId,
      expectedTargetDeviceId: input.identity.deviceId,
      now: input.now,
    })).requestId;
  } catch {
    // The protected route still supplies a response target. The generic id
    // avoids reflecting unverified signed content into the response.
  }
  return {
    senderDeviceId: input.identity.deviceId,
    targetDeviceId: input.request.senderDeviceId,
    result: await createDeviceEnrollmentResult(input.identity, {
      requestId,
      targetDeviceId: input.request.senderDeviceId,
      accepted: false,
      message: input.message,
      now: input.now,
    }),
  };
}

/** Both devices of a pair derive the same epoch from their keys, whichever asked first. */
function derivePairingEpoch(left: JsonWebKey, right: JsonWebKey): Promise<string> {
  return conversationWorkspaceValueDigest([canonicalJwk(left), canonicalJwk(right)].sort());
}

/**
 * History recovery moves pairings to this device's new id and signing key, but
 * their stored epoch still belongs to the replaced key, so each side would
 * reject the other's envelopes. Paired desktops never enroll again by
 * themselves, so correct the stored epochs from the keys before they are used.
 */
export async function refreshPairingEpochs(
  identity: DeviceSigningIdentity,
  devices: readonly PairedDeviceRecord[],
  store: (record: PairedDeviceRecord) => Promise<boolean>,
): Promise<PairedDeviceRecord[]> {
  return Promise.all(devices.map(async (device) => {
    if (device.revokedAt || device.hostDeviceId !== identity.deviceId) return device;
    const pairingEpoch = await derivePairingEpoch(JSON.parse(device.signingPublicKey) as JsonWebKey, identity.publicKey);
    if (pairingEpoch === device.pairingEpoch) return device;
    const updated = { ...device, pairingEpoch };
    if (!await store(updated)) throw new Error("The durable device authorization repository is unavailable.");
    return updated;
  }));
}

/** The stored form of a paired device's public key. */
export function canonicalJwk(value: JsonWebKey): string {
  return JSON.stringify({ crv: value.crv, kty: value.kty, x: value.x, y: value.y });
}

/**
 * Connected conversation hosts this desktop has not paired. Each desktop
 * enrolls these, so a device whose pairing was removed while it was offline
 * enrolls again as soon as OpenRTC reports it connected.
 */
export function desktopsToEnroll(
  connectedDevices: BrowserMeshSnapshot["connectedDevices"],
  pairedDevices: readonly Pick<AuthorizedDeviceRecord, "deviceId">[],
  localDeviceId: string | undefined,
  /** Former local identities (history recovery) that must never re-enroll as peers. */
  retiredDeviceIds: readonly string[] = [],
): string[] {
  const paired = new Set(pairedDevices.map(device => device.deviceId));
  const retired = new Set(retiredDeviceIds);
  return connectedDevices
    .filter(({ deviceId, capabilities }) => deviceId !== localDeviceId && !paired.has(deviceId) && !retired.has(deviceId)
      && capabilities.some(capability => capability.id === "assistant.conversation.v1" && capability.kind === "host"))
    .map(device => device.deviceId);
}
