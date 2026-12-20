import {
  createDeviceEnrollmentRequest,
  createDeviceSigningIdentity,
  type ConversationDeviceEnrollmentRequest,
  type DeviceSigningIdentity,
} from "@assistant/core/conversation";
import { invoke } from "@tauri-apps/api/core";
import { isNativeShell } from "./nativeShell.js";

const IDENTITY_KEY = "openrtc-assistant.mobile.device-signing-identity.v1";
const HOST_KEY = "openrtc-assistant.mobile.enrolled-host.v1";
const COMPUTERS_KEY = "openrtc-assistant.mobile.enrolled-computers.v1";
const LEGACY_IDENTITY_KEY = "openrtc-assistant.mobile.pairing-identity.v1";
const LEGACY_HOST_KEY = "openrtc-assistant.mobile.paired-host.v1";

export interface EnrolledHost {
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

/** Another computer of the account that accepted this phone's enrollment. */
export interface EnrolledComputerKey {
  accountId: string;
  hostDeviceId: string;
  hostSigningPublicKey: JsonWebKey;
  enrollmentEpoch: string;
}

export interface MobileDeviceEnrollmentPersistence {
  loadIdentity(): DeviceSigningIdentity | null | Promise<DeviceSigningIdentity | null>;
  storeIdentity(identity: DeviceSigningIdentity): void | Promise<void>;
  loadHost(): EnrolledHost | null | Promise<EnrolledHost | null>;
  storeHost(host: EnrolledHost): void | Promise<void>;
  /** Forgets the chosen computer and the others. */
  clearHost(): void | Promise<void>;
  loadComputers(): EnrolledComputerKey[] | Promise<EnrolledComputerKey[]>;
  storeComputers(computers: EnrolledComputerKey[]): void | Promise<void>;
}

export function browserMobileDeviceEnrollmentPersistence(
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null =
    typeof localStorage === "undefined" ? null : localStorage,
): MobileDeviceEnrollmentPersistence {
  return {
    loadIdentity: () => parseStored<DeviceSigningIdentity>(
      storage?.getItem(IDENTITY_KEY) ?? storage?.getItem(LEGACY_IDENTITY_KEY),
    ),
    storeIdentity: (identity) => storage?.setItem(IDENTITY_KEY, JSON.stringify(identity)),
    loadHost: () => {
      const current = parseStored<EnrolledHost>(storage?.getItem(HOST_KEY));
      if (current) return current;
      const legacy = parseStored<{
        hostDeviceId: string;
        hostSigningPublicKey: JsonWebKey;
        pairingEpoch?: string;
        hostEpoch?: string;
        workspaceProtocolVersions?: string[];
        pairedAt: string;
      }>(storage?.getItem(LEGACY_HOST_KEY));
      // Legacy QR records were not account-bound. They are intentionally not
      // promoted; the signed-in user-device avenue will enroll again.
      return legacy ? null : null;
    },
    storeHost: (host) => storage?.setItem(HOST_KEY, JSON.stringify(host)),
    clearHost: () => {
      storage?.removeItem(HOST_KEY);
      storage?.removeItem(LEGACY_HOST_KEY);
      storage?.removeItem(COMPUTERS_KEY);
    },
    loadComputers: () => parseStored<EnrolledComputerKey[]>(storage?.getItem(COMPUTERS_KEY)) ?? [],
    storeComputers: (computers) => storage?.setItem(COMPUTERS_KEY, JSON.stringify(computers)),
  };
}

export function nativeAwareMobileDeviceEnrollmentPersistence(): MobileDeviceEnrollmentPersistence {
  if (!isNativeShell()) {
    return browserMobileDeviceEnrollmentPersistence();
  }
  return {
    // Native command names are retained as a storage migration boundary. They
    // store a device key and selected host, not QR grants or endpoint tickets.
    loadIdentity: () => invoke<DeviceSigningIdentity | null>("assistant_mobile_pairing_load", {
      slot: "identity",
    }),
    storeIdentity: (identity) => invoke<void>("assistant_mobile_pairing_store", {
      slot: "identity",
      value: identity,
    }),
    loadHost: async () => {
      const value = await invoke<EnrolledHost | {
        hostDeviceId: string;
        hostSigningPublicKey: JsonWebKey;
        pairingEpoch?: string;
        hostEpoch?: string;
        workspaceProtocolVersions?: string[];
        pairedAt?: string;
      } | null>("assistant_mobile_pairing_load", { slot: "host" });
      if (!value) return null;
      if ("enrollmentEpoch" in value) return value;
      // Legacy QR records were not account-bound. Force a fresh protected
      // same-account enrollment instead of trusting the old bearer handoff.
      return null;
    },
    storeHost: (host) => invoke<void>("assistant_mobile_pairing_store", {
      slot: "host",
      value: host,
    }),
    clearHost: async () => {
      await invoke<void>("assistant_mobile_pairing_delete", { slot: "host" });
      await invoke<void>("assistant_mobile_pairing_delete", { slot: "computers" });
    },
    loadComputers: async () => (await invoke<{ computers: EnrolledComputerKey[] } | null>(
      "assistant_mobile_pairing_load", { slot: "computers" }))?.computers ?? [],
    storeComputers: (computers) => invoke<void>("assistant_mobile_pairing_store", {
      slot: "computers",
      value: { computers },
    }),
  };
}

export async function loadOrCreateClientDeviceIdentity(
  deviceId: string,
  persistence: MobileDeviceEnrollmentPersistence,
): Promise<DeviceSigningIdentity> {
  const stored = await persistence.loadIdentity();
  if (stored) {
    if (stored.deviceId !== deviceId) {
      throw new Error("Stored device signing identity belongs to another durable device.");
    }
    return stored;
  }
  const created = await createDeviceSigningIdentity(deviceId);
  await persistence.storeIdentity(created);
  return created;
}

export async function createClientDeviceEnrollmentRequest(
  hostDeviceId: string,
  identity: DeviceSigningIdentity,
  now = new Date(),
): Promise<{ requestId: string; request: ConversationDeviceEnrollmentRequest }> {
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

function parseStored<T>(value: string | null | undefined): T | null {
  if (!value) return null;
  try {
    return JSON.parse(value) as T;
  } catch {
    return null;
  }
}

function decodeBase64Url(value: string): Uint8Array {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/")
    .padEnd(Math.ceil(value.length / 4) * 4, "=");
  const binary = atob(padded);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}
