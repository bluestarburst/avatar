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

const P256 = { name: "ECDSA", namedCurve: "P-256" } as const;

/** A base64url signature of `text`. */
export async function signText(privateKey: JsonWebKey, text: string): Promise<string> {
  const key = await crypto.subtle.importKey("jwk", privateKey, P256, false, ["sign"]);
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(text));
  return btoa(String.fromCharCode(...new Uint8Array(signature))).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

export async function verifyText(publicKey: JsonWebKey, text: string, signature: string): Promise<boolean> {
  if (!/^[A-Za-z0-9_-]+$/u.test(signature)) return false;
  const key = await crypto.subtle.importKey("jwk", publicKey, P256, false, ["verify"]);
  const bytes = Uint8Array.from(atob(signature.replaceAll("-", "+").replaceAll("_", "/")), character => character.charCodeAt(0));
  return crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, bytes, new TextEncoder().encode(text));
}
