import { z } from "zod";

const idSchema = z.string().trim().min(1).max(128);
const publicJwkSchema = z.object({
  kty: z.literal("EC"),
  crv: z.literal("P-256"),
  x: z.string().min(1).max(128),
  y: z.string().min(1).max(128),
  ext: z.boolean().optional(),
  key_ops: z.array(z.string()).optional(),
}).strict();
const privateJwkSchema = publicJwkSchema.extend({
  d: z.string().min(1).max(128),
}).strict();

export interface DeviceSigningIdentity {
  deviceId: string;
  publicKey: JsonWebKey;
  privateKey: JsonWebKey;
}

export interface AuthorizedDeviceRecord {
  deviceId: string;
  hostDeviceId: string;
  signingPublicKey: string;
  /** Persisted compatibility column; semantically this is the enrollment epoch. */
  pairingEpoch?: string;
  /** Persisted compatibility column; semantically this is the enrollment time. */
  pairedAt: string;
  revokedAt?: string;
}

export async function createDeviceSigningIdentity(
  deviceId: string,
): Promise<DeviceSigningIdentity> {
  idSchema.parse(deviceId);
  const pair = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  );
  return {
    deviceId,
    publicKey: publicJwkSchema.parse(await crypto.subtle.exportKey("jwk", pair.publicKey)),
    privateKey: privateJwkSchema.parse(await crypto.subtle.exportKey("jwk", pair.privateKey)),
  };
}

/** @deprecated Use DeviceSigningIdentity. */
export type PairingIdentity = DeviceSigningIdentity;
/** @deprecated Use AuthorizedDeviceRecord. */
export type PairedDeviceRecord = AuthorizedDeviceRecord;
/** @deprecated Use createDeviceSigningIdentity. */
export const createPairingIdentity = createDeviceSigningIdentity;
