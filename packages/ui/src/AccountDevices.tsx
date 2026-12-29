import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  AccountEntitlementsUnavailable,
  hostedAccountPlatform,
  lastAccountEntitlementDenial,
  listAccountDevices,
  readAccountEntitlementDenial,
  registerAccountDevice,
  removeAccountDevice,
  restoreAccountDevice,
  setAccountDeviceProfile,
  subscribeAccountEntitlementDenial,
  type AccountDeviceList,
  type AccountDeviceView,
  type RemovedAccountDeviceView,
} from "@assistant/core/auth";
import { Button } from "./components.js";
import { SettingsSection } from "./settings.js";

export interface AccountDeviceRow {
  deviceId: string;
  name: string;
  platform: string;
  lastSeenAt: string;
}

/**
 * Devices enrolled on the account. Removing one revokes it on the server and
 * frees the plan slot immediately. A removed device stays out until another
 * device restores it here.
 */
export function AccountDeviceRoster({
  devices,
  removedDevices = [],
  localDeviceId,
  atLimit = false,
  limit,
  message,
  onRemove,
  onRestore,
}: {
  devices: readonly AccountDeviceRow[];
  removedDevices?: readonly (AccountDeviceRow & { removedAt: string })[];
  localDeviceId?: string;
  atLimit?: boolean;
  limit?: number;
  message?: string;
  onRemove?(deviceId: string): Promise<void>;
  onRestore?(deviceId: string): Promise<void>;
}) {
  const [confirming, setConfirming] = useState<string>();
  const [removing, setRemoving] = useState("");
  const [restoring, setRestoring] = useState("");
  const [error, setError] = useState("");
  const notice = message || (atLimit && limit !== undefined && limit >= 0
    ? `This account is at its ${limit}-device limit. Remove one you no longer use, then pair again.`
    : "");

  async function remove(deviceId: string) {
    if (!onRemove) return;
    setRemoving(deviceId);
    setError("");
    try {
      await onRemove(deviceId);
      setConfirming(undefined);
    } catch (next) {
      setError(next instanceof Error ? next.message : "That device could not be removed.");
    } finally {
      setRemoving("");
    }
  }

  async function restore(deviceId: string) {
    if (!onRestore) return;
    setRestoring(deviceId);
    setError("");
    try {
      await onRestore(deviceId);
    } catch (next) {
      setError(next instanceof Error ? next.message : "That device could not be restored.");
    } finally {
      setRestoring("");
    }
  }

  // A removed device cannot bring itself back.
  const restorable = onRestore ? removedDevices.filter((device) => device.deviceId !== localDeviceId) : [];

  return <SettingsSection title="Account devices">
    {notice ? <p role="alert" className="text-sm text-destructive-foreground [overflow-wrap:anywhere]">{notice}</p> : null}
    {devices.length === 0 ? <p className="text-sm text-muted-foreground">No paired devices yet.</p> : <div data-flush className="grid">
      {devices.map((device) => {
        const local = device.deviceId === localDeviceId;
        return <div key={device.deviceId} className="grid gap-2 px-5 py-3">
          <div className="flex min-h-8 items-center gap-3">
            <span className="grid min-w-0 flex-1 gap-0.5">
              <strong className="block truncate text-sm font-medium leading-5">{device.name}</strong>
              <span className="text-xs text-muted-foreground">{platformName(device.platform)} · last seen {formatLastSeen(device.lastSeenAt)}{local ? " · this device" : ""}</span>
            </span>
            {onRemove && !local && confirming !== device.deviceId
              ? <Button type="button" variant="ghost" size="sm" onClick={() => { setError(""); setConfirming(device.deviceId); }}>Remove</Button>
              : null}
          </div>
          {!local && confirming === device.deviceId ? <div role="group" aria-label={`Remove ${device.name}`} className="grid gap-2 rounded-lg bg-muted/50 p-3">
            <p className="text-xs text-muted-foreground">Remove {device.name}? It loses access right away.</p>
            <div className="flex justify-end gap-2">
              <Button type="button" variant="ghost" size="sm" onClick={() => setConfirming(undefined)}>Cancel</Button>
              <Button type="button" variant="destructive" size="sm" disabled={removing === device.deviceId}
                onClick={() => void remove(device.deviceId)}>{removing === device.deviceId ? "Removing…" : "Remove device"}</Button>
            </div>
          </div> : null}
        </div>;
      })}
    </div>}
    {restorable.length ? <details className="text-sm">
      <summary className="cursor-pointer text-muted-foreground">Removed devices ({restorable.length})</summary>
      <div className="grid">
        {restorable.map((device) => <div key={device.deviceId} className="flex min-h-8 items-center gap-3 py-3">
          <span className="grid min-w-0 flex-1 gap-0.5">
            <strong className="block truncate text-sm font-medium leading-5">{device.name}</strong>
            <span className="text-xs text-muted-foreground">{platformName(device.platform)} · removed {formatLastSeen(device.removedAt)} · {device.deviceId.slice(0, 8)}</span>
          </span>
          <Button type="button" variant="ghost" size="sm" aria-label={`Restore ${device.name}`} disabled={Boolean(restoring)}
            onClick={() => void restore(device.deviceId)}>{restoring === device.deviceId ? "Restoring…" : "Restore"}</Button>
        </div>)}
      </div>
    </details> : null}
    {error ? <p role="alert" className="text-xs text-destructive [overflow-wrap:anywhere]">{error}</p> : null}
  </SettingsSection>;
}

const PLATFORM_NAMES: Record<string, string> = { ios: "iOS", macos: "macOS", windows: "Windows", android: "Android", linux: "Linux", web: "Web" };

function platformName(platform: string): string {
  return PLATFORM_NAMES[platform] ?? platform;
}

function formatLastSeen(value: string): string {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return "unknown";
  return new Date(parsed).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

/**
 * Loads the hosted account device ledger and adds this device when it is missing: other
 * devices hide an offline device that is not on it. Returns an empty ready=false state
 * until sign-in is configured.
 */
export function useAccountDeviceLedger(localName?: string, localDeviceId?: string): {
  devices: AccountDeviceView[];
  removedDevices: RemovedAccountDeviceView[];
  limit?: number;
  atLimit: boolean;
  message: string;
  ready: boolean;
  remove(deviceId: string): Promise<void>;
  restore(deviceId: string): Promise<void>;
} {
  const denial = useSyncExternalStore(subscribeAccountEntitlementDenial, lastAccountEntitlementDenial, () => null);
  const [devices, setDevices] = useState<AccountDeviceView[]>([]);
  const [removedDevices, setRemovedDevices] = useState<RemovedAccountDeviceView[]>([]);
  const [atLimit, setAtLimit] = useState(false);
  const [limit, setLimit] = useState<number>();
  const [message, setMessage] = useState("");
  const [ready, setReady] = useState(false);
  // One attempt per id: a refusal changes the denial, which loads the list again.
  const registered = useRef<string>(undefined);
  function show(list: AccountDeviceList) {
    setDevices(list.devices);
    setRemovedDevices(list.removedDevices);
    setAtLimit(list.atLimit);
    setLimit(list.limit);
  }

  useEffect(() => {
    setAccountDeviceProfile({ name: localName, platform: hostedAccountPlatform() });
  }, [localName]);

  useEffect(() => {
    let cancelled = false;
    void listAccountDevices().then(async (list) => {
      if (cancelled || !localDeviceId || registered.current === localDeviceId
        || list.devices.some((device) => device.deviceId === localDeviceId)) return list;
      registered.current = localDeviceId;
      // A refusal is already kept as the account denial; the list itself is still valid.
      return registerAccountDevice(localDeviceId).then(listAccountDevices).catch(() => list);
    }).then((list) => {
      if (cancelled) return;
      show(list);
      setMessage("");
      setReady(true);
    }).catch((error: unknown) => {
      if (cancelled || error instanceof AccountEntitlementsUnavailable) return;
      const parsed = readAccountEntitlementDenial(error);
      setMessage(parsed?.message || (error instanceof Error ? error.message : "Devices could not be loaded."));
      if (parsed?.devices) setDevices(parsed.devices);
      if (typeof parsed?.limit === "number") setLimit(parsed.limit);
      setReady(true);
    });
    return () => { cancelled = true; };
  }, [denial, localName, localDeviceId]);

  return {
    devices: devices.length ? devices : denial?.devices ?? [],
    removedDevices,
    limit: limit ?? denial?.limit,
    atLimit: atLimit || denial?.reason === "device-limit",
    message,
    ready: ready || Boolean(denial?.devices?.length),
    remove: async (deviceId) => {
      // A freed slot lets a device refused by the limit try again.
      registered.current = undefined;
      show(await removeAccountDevice(deviceId));
      setMessage("Device removed. Its access is revoked and you can pair another one.");
    },
    restore: async (deviceId) => {
      show(await restoreAccountDevice(deviceId));
      setMessage("Device restored. It can sign in to this account again.");
    },
  };
}

/** Loads the server device ledger. Hidden when sign-in is not configured. */
export function ConnectedAccountDevices({ localDeviceId, localName }: {
  localDeviceId?: string;
  localName?: string;
}) {
  const denial = useSyncExternalStore(subscribeAccountEntitlementDenial, lastAccountEntitlementDenial, () => null);
  const ledger = useAccountDeviceLedger(localName, localDeviceId);
  if (!ledger.ready && !denial?.devices?.length) return null;
  const blocked = denial?.reason === "device-limit" || denial?.reason === "hosted-cap" || denial?.reason === "device-revoked";
  return <AccountDeviceRoster
    devices={ledger.devices}
    localDeviceId={localDeviceId}
    atLimit={ledger.atLimit}
    limit={ledger.limit}
    message={ledger.message || (blocked ? denial?.message : "")}
    removedDevices={ledger.removedDevices}
    onRemove={ledger.remove}
    onRestore={ledger.restore}
  />;
}
