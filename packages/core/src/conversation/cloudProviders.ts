/**
 * Account-wide cloud provider secrets. The replica stores only a ciphertext
 * and one envelope per enrolled device. Each device opens its envelope with
 * the same P-256 key it uses to sign the log.
 */

export interface CloudProviderSecret {
  apiKey: string;
  accountId?: string;
  gatewayId?: string;
  gatewayToken?: string;
}

export interface CloudProviderRecipient {
  deviceId: string;
  publicKey: JsonWebKey;
}

export interface CloudProviderEnvelope {
  deviceId: string;
  ephemeralPublicKey: { kty: "EC"; crv: "P-256"; x: string; y: string };
  iv: string;
  wrappedKey: string;
}

export interface SealedCloudProvider {
  algorithm: "p256-aes-256-gcm";
  iv: string;
  ciphertext: string;
  envelopes: CloudProviderEnvelope[];
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function base64ToBytes(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function ecdhJwk(jwk: JsonWebKey): JsonWebKey {
  const next: JsonWebKey = { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y };
  if (jwk.d) next.d = jwk.d;
  return next;
}

async function importPublic(jwk: JsonWebKey): Promise<CryptoKey> {
  return crypto.subtle.importKey("jwk", ecdhJwk(jwk), { name: "ECDH", namedCurve: "P-256" }, true, []);
}

async function importPrivate(jwk: JsonWebKey): Promise<CryptoKey> {
  return crypto.subtle.importKey("jwk", ecdhJwk(jwk), { name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
}

export async function sealCloudProviderSecret(
  secret: CloudProviderSecret,
  recipients: readonly CloudProviderRecipient[],
): Promise<SealedCloudProvider> {
  if (!recipients.length) throw new Error("A provider key needs at least one enrolled device.");
  if (secret.apiKey.length < 1 || secret.apiKey.length > 16384) throw new Error("Enter a provider API key.");
  const contentKey = crypto.getRandomValues(new Uint8Array(32));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const aes = await crypto.subtle.importKey("raw", contentKey, "AES-GCM", false, ["encrypt"]);
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    aes,
    new TextEncoder().encode(JSON.stringify(secret)),
  ));
  const envelopes: CloudProviderEnvelope[] = [];
  for (const recipient of recipients) {
    const ephemeral = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
    const publicJwk = await crypto.subtle.exportKey("jwk", ephemeral.publicKey);
    const shared = await crypto.subtle.deriveBits(
      { name: "ECDH", public: await importPublic(recipient.publicKey) },
      ephemeral.privateKey,
      256,
    );
    const wrapIv = crypto.getRandomValues(new Uint8Array(12));
    const wrapKey = await crypto.subtle.importKey("raw", shared, "AES-GCM", false, ["encrypt"]);
    const wrapped = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: wrapIv }, wrapKey, contentKey));
    if (!publicJwk.x || !publicJwk.y) throw new Error("The device key could not be sealed.");
    envelopes.push({
      deviceId: recipient.deviceId,
      ephemeralPublicKey: { kty: "EC", crv: "P-256", x: publicJwk.x, y: publicJwk.y },
      iv: bytesToBase64(wrapIv),
      wrappedKey: bytesToBase64(wrapped),
    });
  }
  return { algorithm: "p256-aes-256-gcm", iv: bytesToBase64(iv), ciphertext: bytesToBase64(ciphertext), envelopes };
}

export async function openCloudProviderSecret(
  sealed: SealedCloudProvider,
  deviceId: string,
  privateKey: JsonWebKey,
): Promise<CloudProviderSecret> {
  const envelope = sealed.envelopes.find(item => item.deviceId === deviceId);
  if (!envelope) throw new Error("This device has no copy of that provider key.");
  const shared = await crypto.subtle.deriveBits(
    { name: "ECDH", public: await importPublic(envelope.ephemeralPublicKey) },
    await importPrivate(privateKey),
    256,
  );
  const wrapKey = await crypto.subtle.importKey("raw", shared, "AES-GCM", false, ["decrypt"]);
  const contentKey = new Uint8Array(await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: base64ToBytes(envelope.iv) },
    wrapKey,
    base64ToBytes(envelope.wrappedKey),
  ));
  const aes = await crypto.subtle.importKey("raw", contentKey, "AES-GCM", false, ["decrypt"]);
  const plaintext = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: base64ToBytes(sealed.iv) },
    aes,
    base64ToBytes(sealed.ciphertext),
  );
  const secret = JSON.parse(new TextDecoder().decode(plaintext)) as CloudProviderSecret;
  if (typeof secret.apiKey !== "string" || !secret.apiKey) throw new Error("The provider key could not be opened.");
  return secret;
}

/** Device ids on the roster that cannot open this record yet. */
export function devicesMissingProviderEnvelope(sealed: SealedCloudProvider, deviceIds: readonly string[]): string[] {
  const covered = new Set(sealed.envelopes.map(envelope => envelope.deviceId));
  return deviceIds.filter(deviceId => !covered.has(deviceId));
}
