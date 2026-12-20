import type { ProfileHost } from "@assistant/ui";

export const LOCAL_HOST_NAME = "This computer";

/** A paired device as the desktop mesh sees it. `harnessHost` is true when it can run Hermes profiles. */
export interface RosterDevice {
  id: string;
  name: string;
  harnessHost: boolean;
}

export interface AccountRosterDevice {
  deviceId: string;
  displayName: string;
  platform: string | null;
  revoked: boolean;
}

/**
 * Computers an agent can run on: this computer and each paired device that
 * can run Hermes. A template's preferred computer is chosen from this list.
 */
export function projectDesktopHosts(
  devices: readonly RosterDevice[], localDeviceId: string | undefined, account: readonly AccountRosterDevice[] = [],
): ProfileHost[] {
  const hosts = new Map<string, ProfileHost>();
  const connected = new Map(devices.map(device => [device.id, device]));
  for (const device of account) {
    if (!device.revoked && ["macos", "windows", "linux"].includes(device.platform ?? "")) {
      hosts.set(device.deviceId, { id: device.deviceId, name: device.displayName, online: connected.has(device.deviceId) });
    }
  }
  if (localDeviceId) hosts.set(localDeviceId, { id: localDeviceId, name: LOCAL_HOST_NAME, online: true });
  for (const device of devices) {
    if (device.id !== localDeviceId && device.harnessHost && !account.some(item => item.deviceId === device.id && item.revoked)) {
      hosts.set(device.id, { id: device.id, name: hosts.get(device.id)?.name ?? device.name, online: true });
    }
  }
  return [...hosts.values()].sort((left, right) =>
    Number(right.id === localDeviceId) - Number(left.id === localDeviceId) || left.name.localeCompare(right.name));
}
