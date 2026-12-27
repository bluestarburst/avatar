import { z } from "zod";
import type { AuthorizedDeviceRecord, DeviceSigningIdentity } from "./deviceIdentity.js";
import { ASSISTANT_CONVERSATION_WORKSPACE_PROTOCOL_VERSION } from "./workspaceProtocol.js";

export const ASSISTANT_DEVICE_ENROLLMENT_PROTOCOL_VERSION = "1.0" as const;
export const ASSISTANT_DEVICE_ENROLLMENT_MAX_AGE_MS = 5 * 60 * 1000;

const id = z.string().trim().min(1).max(128);
const isoDate = z.string().datetime({ offset: true });
const publicJwkSchema = z.object({
  kty: z.literal("EC"),
  crv: z.literal("P-256"),
  x: z.string().min(1).max(128),
  y: z.string().min(1).max(128),
  ext: z.boolean().optional(),
  key_ops: z.array(z.string()).optional(),
}).strict();

export const deviceEnrollmentRequestPayloadSchema = z.object({
  protocolVersion: z.literal(ASSISTANT_DEVICE_ENROLLMENT_PROTOCOL_VERSION),
  requestId: id,
  senderDeviceId: id,
  targetDeviceId: id,
  clientSigningPublicKey: publicJwkSchema,
  requestedAt: isoDate,
}).strict();

export const signedDeviceEnrollmentRequestSchema = z.object({
  payload: z.string().min(1).max(16_384),
  signature: z.string().min(1).max(1_024),
}).strict();

/**
 * The refusal of a device whose access the user revoked. Any other refusal means
 * the host could not decide, for example because it is still starting.
 */
export const DEVICE_ACCESS_REVOKED = "Device access was revoked. On the host, open Devices and choose Allow access again.";

export const deviceEnrollmentResultPayloadSchema = z.object({
  protocolVersion: z.literal(ASSISTANT_DEVICE_ENROLLMENT_PROTOCOL_VERSION),
  requestId: id,
  senderDeviceId: id,
  targetDeviceId: id,
  hostSigningPublicKey: publicJwkSchema,
  accepted: z.boolean(),
  message: z.string().trim().min(1).max(2_048),
  enrollmentEpoch: id.optional(),
  hostEpoch: id.optional(),
  harnessAuthorityEpoch: id.optional(),
  workspaceProtocolVersions: z.array(
    z.literal(ASSISTANT_CONVERSATION_WORKSPACE_PROTOCOL_VERSION),
  ).min(1).max(4).optional(),
  decidedAt: isoDate,
}).strict().superRefine((value, context) => {
  if (!value.accepted) return;
  for (const [field, present] of [
    ["enrollmentEpoch", Boolean(value.enrollmentEpoch)],
    ["hostEpoch", Boolean(value.hostEpoch)],
    ["workspaceProtocolVersions", Boolean(value.workspaceProtocolVersions?.length)],
  ] as const) {
    if (!present) {
      context.addIssue({
        code: "custom",
        path: [field],
        message: `Accepted device enrollment results require ${field}.`,
      });
    }
  }
});

export const signedDeviceEnrollmentResultSchema = z.object({
  payload: z.string().min(1).max(16_384),
  signature: z.string().min(1).max(1_024),
}).strict();

export type { AuthorizedDeviceRecord, DeviceSigningIdentity } from "./deviceIdentity.js";
export type DeviceEnrollmentRequestPayload = z.infer<typeof deviceEnrollmentRequestPayloadSchema>;
export type SignedDeviceEnrollmentRequest = z.infer<typeof signedDeviceEnrollmentRequestSchema>;
export type DeviceEnrollmentResultPayload = z.infer<typeof deviceEnrollmentResultPayloadSchema>;
export type SignedDeviceEnrollmentResult = z.infer<typeof signedDeviceEnrollmentResultSchema>;

export async function createDeviceEnrollmentRequest(
  identity: DeviceSigningIdentity,
  targetDeviceId: string,
  options: { requestId?: string; now?: Date } = {},
): Promise<SignedDeviceEnrollmentRequest> {
  const payload = deviceEnrollmentRequestPayloadSchema.parse({
    protocolVersion: ASSISTANT_DEVICE_ENROLLMENT_PROTOCOL_VERSION,
    requestId: options.requestId ?? crypto.randomUUID(),
    senderDeviceId: identity.deviceId,
    targetDeviceId,
    clientSigningPublicKey: identity.publicKey,
    requestedAt: (options.now ?? new Date()).toISOString(),
  });
  return signEnvelope(payload, identity.privateKey, signedDeviceEnrollmentRequestSchema);
}

export async function verifyDeviceEnrollmentRequest(
  request: SignedDeviceEnrollmentRequest,
  options: {
    expectedSenderDeviceId?: string;
    expectedTargetDeviceId?: string;
    now?: Date;
    maxAgeMs?: number;
  } = {},
): Promise<DeviceEnrollmentRequestPayload> {
  const payload = await verifyEnvelope(
    signedDeviceEnrollmentRequestSchema.parse(request),
    deviceEnrollmentRequestPayloadSchema,
    (value) => value.clientSigningPublicKey,
  );
  assertRouteBinding(payload, options);
  assertFresh(payload.requestedAt, options.now, options.maxAgeMs);
  return payload;
}

export async function createDeviceEnrollmentResult(
  identity: DeviceSigningIdentity,
  input: {
    requestId: string;
    targetDeviceId: string;
    accepted: boolean;
    message: string;
    enrollmentEpoch?: string;
    hostEpoch?: string;
    harnessAuthorityEpoch?: string;
    workspaceProtocolVersions?: string[];
    now?: Date;
  },
): Promise<SignedDeviceEnrollmentResult> {
  const payload = deviceEnrollmentResultPayloadSchema.parse({
    protocolVersion: ASSISTANT_DEVICE_ENROLLMENT_PROTOCOL_VERSION,
    requestId: input.requestId,
    senderDeviceId: identity.deviceId,
    targetDeviceId: input.targetDeviceId,
    hostSigningPublicKey: identity.publicKey,
    accepted: input.accepted,
    message: input.message,
    enrollmentEpoch: input.enrollmentEpoch,
    hostEpoch: input.hostEpoch,
    harnessAuthorityEpoch: input.harnessAuthorityEpoch,
    workspaceProtocolVersions: input.workspaceProtocolVersions,
    decidedAt: (input.now ?? new Date()).toISOString(),
  });
  return signEnvelope(payload, identity.privateKey, signedDeviceEnrollmentResultSchema);
}

export async function verifyDeviceEnrollmentResult(
  result: SignedDeviceEnrollmentResult,
  options: {
    expectedRequestId?: string;
    expectedSenderDeviceId?: string;
    expectedTargetDeviceId?: string;
    expectedHostSigningPublicKey?: JsonWebKey;
    now?: Date;
    maxAgeMs?: number;
  } = {},
): Promise<DeviceEnrollmentResultPayload> {
  const payload = await verifyEnvelope(
    signedDeviceEnrollmentResultSchema.parse(result),
    deviceEnrollmentResultPayloadSchema,
    (value) => value.hostSigningPublicKey,
  );
  assertRouteBinding(payload, options);
  if (options.expectedRequestId && payload.requestId !== options.expectedRequestId) {
    throw new Error("Device enrollment result does not match the active request.");
  }
  if (
    options.expectedHostSigningPublicKey
    && canonicalJwk(payload.hostSigningPublicKey)
      !== canonicalJwk(options.expectedHostSigningPublicKey)
  ) {
    throw new Error("Device enrollment result changed the pinned host identity.");
  }
  assertFresh(payload.decidedAt, options.now, options.maxAgeMs);
  return payload;
}

export function authorizedDeviceRecordFromEnrollment(
  request: DeviceEnrollmentRequestPayload,
  hostDeviceId: string,
  enrollmentEpoch: string,
  enrolledAt: string,
): AuthorizedDeviceRecord {
  return {
    deviceId: request.senderDeviceId,
    hostDeviceId,
    signingPublicKey: canonicalJwk(request.clientSigningPublicKey),
    // The workspace repository schema predates same-account enrollment. Keep
    // its persisted column as a compatibility boundary while all new product
    // protocol and UI terminology uses enrollmentEpoch.
    pairingEpoch: enrollmentEpoch,
    pairedAt: enrolledAt,
  };
}

function assertRouteBinding(
  payload: { senderDeviceId: string; targetDeviceId: string },
  options: { expectedSenderDeviceId?: string; expectedTargetDeviceId?: string },
): void {
  if (
    options.expectedSenderDeviceId
    && payload.senderDeviceId !== options.expectedSenderDeviceId
  ) {
    throw new Error("Device enrollment sender does not match the admitted OpenRTC device.");
  }
  if (
    options.expectedTargetDeviceId
    && payload.targetDeviceId !== options.expectedTargetDeviceId
  ) {
    throw new Error("Device enrollment targets another device.");
  }
}

function assertFresh(value: string, now = new Date(), maxAgeMs = ASSISTANT_DEVICE_ENROLLMENT_MAX_AGE_MS): void {
  if (!Number.isSafeInteger(maxAgeMs) || maxAgeMs < 0) {
    throw new Error("Device enrollment maximum age is invalid.");
  }
  const issuedAt = Date.parse(value);
  const current = now.getTime();
  if (issuedAt > current + 30_000 || issuedAt < current - maxAgeMs) {
    throw new Error("Device enrollment message is outside the accepted time window.");
  }
}

async function signEnvelope<TPayload extends object, TEnvelope>(
  payload: TPayload,
  privateJwk: JsonWebKey,
  schema: z.ZodType<TEnvelope>,
): Promise<TEnvelope> {
  const encodedPayload = encodeBase64Url(
    new TextEncoder().encode(canonicalJson(payload)),
  );
  const privateKey = await crypto.subtle.importKey(
    "jwk",
    privateJwk,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    privateKey,
    new TextEncoder().encode(encodedPayload),
  );
  return schema.parse({
    payload: encodedPayload,
    signature: encodeBase64Url(new Uint8Array(signature)),
  });
}

async function verifyEnvelope<TPayload extends object, TEnvelope extends {
  payload: string;
  signature: string;
}>(
  envelope: TEnvelope,
  payloadSchema: z.ZodType<TPayload>,
  key: (payload: TPayload) => JsonWebKey,
): Promise<TPayload> {
  const decoded = JSON.parse(
    new TextDecoder().decode(decodeBase64Url(envelope.payload)),
  ) as unknown;
  const payload = payloadSchema.parse(decoded);
  const publicKey = await crypto.subtle.importKey(
    "jwk",
    key(payload),
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["verify"],
  );
  const valid = await crypto.subtle.verify(
    { name: "ECDSA", hash: "SHA-256" },
    publicKey,
    decodeBase64Url(envelope.signature),
    new TextEncoder().encode(envelope.payload),
  );
  if (!valid) throw new Error("Device enrollment signature is invalid.");
  return payload;
}

function canonicalJwk(value: JsonWebKey): string {
  return JSON.stringify({ crv: value.crv, kty: value.kty, x: value.x, y: value.y });
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function encodeBase64Url(value: Uint8Array): string {
  let binary = "";
  for (const byte of value) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function decodeBase64Url(value: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error("Invalid base64url value.");
  const padded = value.replace(/-/g, "+").replace(/_/g, "/")
    .padEnd(Math.ceil(value.length / 4) * 4, "=");
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}
