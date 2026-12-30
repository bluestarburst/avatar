import { getApp, getApps } from "firebase/app";
import { getFunctions, httpsCallable } from "firebase/functions";

export interface AccountDeviceView {
  deviceId: string;
  name: string;
  platform: string;
  lastSeenAt: string;
}

export interface RemovedAccountDeviceView extends AccountDeviceView {
  removedAt: string;
}

export interface AccountEntitlementDenial {
  reason: string;
  message: string;
  managePath?: string;
  devices?: AccountDeviceView[];
  limit?: number;
}

export interface AccountDeviceList {
  devices: AccountDeviceView[];
  removedDevices: RemovedAccountDeviceView[];
  limit: number;
  atLimit: boolean;
  tier: string;
}

const APP_FIREBASE_NAME = "assistant-app-auth";

let functionsRegion: string | undefined;
let deviceProfile = { name: "This device", platform: "" };
let lastDenial: AccountEntitlementDenial | null = null;
const denialListeners = new Set<() => void>();

export function rememberAssistantFunctionsRegion(region: string | undefined): void {
  functionsRegion = region?.trim() || undefined;
}

export function setAccountDeviceProfile(profile: { name?: string; platform?: string }): void {
  deviceProfile = {
    name: clean(profile.name, deviceProfile.name, 80),
    platform: clean(profile.platform, deviceProfile.platform, 40),
  };
}

export function accountDeviceProfile(): { name: string; platform: string } {
  // A device that registers before its app names it still says what it is.
  return { name: deviceProfile.name, platform: deviceProfile.platform || hostedAccountPlatform() };
}

/** Browser builds report `web`. Native shells report the operating system. */
export function hostedAccountPlatform(): string {
  const tauri = typeof globalThis !== "undefined" && ("__TAURI_INTERNALS__" in globalThis || "__TAURI__" in globalThis);
  const ua = typeof navigator === "undefined" ? "" : navigator.userAgent;
  const os = /android/i.test(ua) ? "android"
    // An iPad's web view calls itself a Mac; no Mac has a touch screen.
    : /iphone|ipad/i.test(ua) || (/mac/i.test(ua) && navigator.maxTouchPoints > 1) ? "ios"
      : /mac/i.test(ua) ? "macos"
        : /win/i.test(ua) ? "windows"
          : /linux/i.test(ua) ? "linux"
            : "unknown";
  return tauri ? os : "web";
}

export function readAccountEntitlementDenial(error: unknown): AccountEntitlementDenial | null {
  if (!error || typeof error !== "object") return null;
  const record = error as { details?: unknown; customData?: unknown; message?: unknown };
  const details = record.details && typeof record.details === "object"
    ? record.details as Record<string, unknown>
    : record.customData && typeof record.customData === "object"
      ? record.customData as Record<string, unknown>
      : null;
  const reason = typeof details?.reason === "string" ? details.reason : "";
  if (!reason) return null;
  const devices = Array.isArray(details?.devices)
    ? details.devices.flatMap(readDevice)
    : undefined;
  return {
    reason,
    message: typeof record.message === "string" && record.message.trim()
      ? record.message
      : typeof details?.message === "string" ? details.message : "This account cannot use hosted Avatar right now.",
    ...(typeof details?.managePath === "string" ? { managePath: details.managePath } : {}),
    ...(devices ? { devices } : {}),
    ...(typeof details?.limit === "number" ? { limit: details.limit } : {}),
  };
}

export function rememberAccountEntitlementDenial(denial: AccountEntitlementDenial | null): void {
  lastDenial = denial;
  for (const listener of denialListeners) listener();
}

export function lastAccountEntitlementDenial(): AccountEntitlementDenial | null {
  return lastDenial;
}

export function subscribeAccountEntitlementDenial(listener: () => void): () => void {
  denialListeners.add(listener);
  return () => denialListeners.delete(listener);
}

export async function listAccountDevices(): Promise<AccountDeviceList> {
  return readDeviceList(await call<Partial<AccountDeviceList>>("listAssistantDevices", {}));
}

/**
 * Adds this device to the account list. Sign-in does this too, but only when OpenRTC
 * asks for a new assertion, which a device that stays signed in may not do for a long time.
 * The server refuses a removed device until another device restores it.
 */
export async function registerAccountDevice(deviceId: string): Promise<void> {
  await call("mintAssistantOpenRtcAssertion", { deviceId, deviceName: accountDeviceProfile().name, platform: accountDeviceProfile().platform });
}

export async function removeAccountDevice(deviceId: string): Promise<AccountDeviceList> {
  const result = await call<Partial<AccountDeviceList>>("removeAssistantDevice", { deviceId });
  rememberAccountEntitlementDenial(null);
  return readDeviceList(result);
}

export async function restoreAccountDevice(deviceId: string): Promise<AccountDeviceList> {
  const result = await call<Partial<AccountDeviceList>>("restoreAssistantDevice", { deviceId });
  rememberAccountEntitlementDenial(null);
  return readDeviceList(result);
}

function readDeviceList(result: Partial<AccountDeviceList>): AccountDeviceList {
  return {
    devices: Array.isArray(result.devices) ? result.devices : [],
    removedDevices: Array.isArray(result.removedDevices) ? result.removedDevices : [],
    limit: typeof result.limit === "number" ? result.limit : 5,
    atLimit: result.atLimit === true,
    tier: typeof result.tier === "string" ? result.tier : "free",
  };
}

export async function reserveAccountAutomation(input: { automationId: string; alwaysOn: boolean }): Promise<void> {
  await call("reserveAssistantAutomation", input);
}

export async function releaseAccountAutomation(automationId: string): Promise<void> {
  await call("releaseAssistantAutomation", { automationId });
}

export async function reserveAccountMemoryTraces(count: number): Promise<void> {
  await call("reserveAssistantMemoryTraces", { count });
}

export async function releaseAccountMemoryTraces(count: number): Promise<void> {
  await call("releaseAssistantMemoryTraces", { count });
}

export async function authorizeAccountCapability(capabilityId: string): Promise<void> {
  await call("authorizeAssistantCapability", { capabilityId });
}

export class AccountEntitlementsUnavailable extends Error {
  constructor() {
    super("Account limits are unavailable until sign-in is configured.");
  }
}

async function call<T>(name: string, data: Record<string, unknown>): Promise<T> {
  const app = getApps().find((candidate) => candidate.name === APP_FIREBASE_NAME);
  if (!app) throw new AccountEntitlementsUnavailable();
  try {
    const callable = httpsCallable<Record<string, unknown>, T>(getFunctions(getApp(APP_FIREBASE_NAME), functionsRegion), name);
    const result = await callable(data);
    return result.data;
  } catch (error) {
    const denial = readAccountEntitlementDenial(error);
    if (denial) rememberAccountEntitlementDenial(denial);
    throw error;
  }
}

function readDevice(value: unknown): AccountDeviceView[] {
  if (!value || typeof value !== "object") return [];
  const device = value as Partial<AccountDeviceView>;
  if (typeof device.deviceId !== "string" || !device.deviceId) return [];
  return [{
    deviceId: device.deviceId,
    name: typeof device.name === "string" && device.name ? device.name : "Device",
    platform: typeof device.platform === "string" && device.platform ? device.platform : "unknown",
    lastSeenAt: typeof device.lastSeenAt === "string" ? device.lastSeenAt : "",
  }];
}

function clean(value: string | undefined, fallback: string, max: number): string {
  const text = value?.replace(/[\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim() ?? "";
  return (text || fallback).slice(0, max);
}
