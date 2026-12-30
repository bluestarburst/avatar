import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  AccountEntitlementsUnavailable,
  accountDeviceProfile,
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

/** What the account has to say about its devices: a refusal, a failed load, or the plan's limit. */
export function accountDeviceNotice({ message, atLimit, limit }: { message?: string; atLimit?: boolean; limit?: number }): string {
  return message || (atLimit && limit !== undefined && limit >= 0
    ? `This account is at its ${limit}-device limit. Remove one you no longer use, then pair again.`
    : "");
}

/** Second line of a device that is away: "iOS · last seen Dec 27, 2026, 4:30 AM". */
export function accountDeviceDetail(device: Pick<AccountDeviceRow, "platform" | "lastSeenAt">): string {
  return `${platformName(device.platform)} · last seen ${formatLastSeen(device.lastSeenAt)}`;
}

/** Devices taken off the account. One stays out until another device restores it here. */
export function RemovedAccountDevices({ devices, localDeviceId, onRestore }: {
  devices: readonly (AccountDeviceRow & { removedAt: string })[];
  localDeviceId?: string;
  onRestore(deviceId: string): Promise<void>;
}) {
  const [restoring, setRestoring] = useState("");
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  // A removed device cannot bring itself back.
  const restorable = devices.filter((device) => device.deviceId !== localDeviceId);

  async function restore(device: AccountDeviceRow) {
    setRestoring(device.deviceId);
    setError(""); setStatus("");
    try {
      await onRestore(device.deviceId);
      setStatus(`${device.name} can sign in again.`);
    } catch (next) {
      setError(next instanceof Error ? next.message : "That device could not be restored.");
    } finally {
      setRestoring("");
    }
  }

  return <>
    {restorable.length ? <details className="text-sm">
      <summary className="cursor-pointer text-muted-foreground">Removed devices ({restorable.length})</summary>
      <div className="grid">
        {restorable.map((device) => <div key={device.deviceId} className="flex min-h-8 items-center gap-3 py-3">
          <span className="grid min-w-0 flex-1 gap-0.5">
            <strong className="block truncate text-sm font-medium leading-5">{device.name}</strong>
            <span className="text-xs text-muted-foreground">{platformName(device.platform)} · removed {formatLastSeen(device.removedAt)} · {device.deviceId.slice(0, 8)}</span>
          </span>
          <Button type="button" variant="ghost" size="sm" aria-label={`Restore ${device.name}`} disabled={Boolean(restoring)}
            onClick={() => void restore(device)}>{restoring === device.deviceId ? "Restoring…" : "Restore"}</Button>
        </div>)}
      </div>
    </details> : null}
    {status ? <p role="status" className="text-xs text-muted-foreground">{status}</p> : null}
    {error ? <p role="alert" className="text-xs text-destructive [overflow-wrap:anywhere]">{error}</p> : null}
  </>;
}

/**
 * The account's devices as one list. Removing one revokes it on the server and
 * frees the plan slot immediately.
 */
export function AccountDeviceRoster({ devices, others = [], statusOf, removedDevices = [], localDeviceId, notice, onRemove, onRestore }: {
  devices: readonly AccountDeviceRow[];
  /** Reachable devices the account does not list. */
  others?: readonly { deviceId: string; name: string }[];
  /** How a device is doing now; without it the row says when it was last seen. */
  statusOf?(deviceId: string): string | undefined;
  removedDevices?: readonly (AccountDeviceRow & { removedAt: string })[];
  localDeviceId?: string;
  notice?: string;
  onRemove?(deviceId: string): Promise<void>;
  onRestore?(deviceId: string): Promise<void>;
}) {
  const [confirming, setConfirming] = useState<string>();
  const [removing, setRemoving] = useState("");
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");

  async function remove(device: AccountDeviceRow) {
    if (!onRemove) return;
    setRemoving(device.deviceId);
    setError("");
    try {
      await onRemove(device.deviceId);
      setConfirming(undefined);
      setStatus(`${device.name} was removed.`);
    } catch (next) {
      setError(next instanceof Error ? next.message : "That device could not be removed.");
    } finally {
      setRemoving("");
    }
  }

  return <SettingsSection title="Your devices">
    {notice ? <p role="alert" className="text-sm text-destructive-foreground [overflow-wrap:anywhere]">{notice}</p> : null}
    {devices.length + others.length === 0 ? <p className="text-sm text-muted-foreground">No paired devices yet.</p> : <div data-flush className="grid">
      {devices.map((device) => {
        const local = device.deviceId === localDeviceId;
        return <div key={device.deviceId} className="grid gap-2 px-5 py-3">
          <div className="flex min-h-8 items-center gap-3">
            <span className="grid min-w-0 flex-1 gap-0.5">
              <strong className="block truncate text-sm font-medium leading-5">{device.name}</strong>
              <span className="text-xs text-muted-foreground">{local ? "This device" : statusOf?.(device.deviceId) ?? accountDeviceDetail(device)}</span>
            </span>
            {onRemove && !local && confirming !== device.deviceId
              ? <Button type="button" variant="ghost" size="sm" aria-label={`Remove ${device.name}`} onClick={() => { setError(""); setStatus(""); setConfirming(device.deviceId); }}>Remove</Button>
              : null}
          </div>
          {!local && confirming === device.deviceId ? <div role="group" aria-label={`Remove ${device.name}`} className="grid gap-2 rounded-lg bg-muted/50 p-3">
            <p className="text-xs text-muted-foreground">Remove {device.name}? It loses access right away.</p>
            <div className="flex justify-end gap-2">
              <Button type="button" variant="ghost" size="sm" onClick={() => setConfirming(undefined)}>Cancel</Button>
              <Button type="button" variant="destructive" size="sm" disabled={removing === device.deviceId}
                onClick={() => void remove(device)}>{removing === device.deviceId ? "Removing…" : "Remove device"}</Button>
            </div>
          </div> : null}
        </div>;
      })}
      {others.map((device) => <div key={device.deviceId} className="grid gap-0.5 px-5 py-3">
        <strong className="block truncate text-sm font-medium leading-5">{device.name}</strong>
        <span className="text-xs text-muted-foreground">{statusOf?.(device.deviceId) ?? "Online"}</span>
      </div>)}
    </div>}
    {status ? <p role="status" className="text-xs text-muted-foreground">{status}</p> : null}
    {error ? <p role="alert" className="text-xs text-destructive [overflow-wrap:anywhere]">{error}</p> : null}
    {onRestore ? <RemovedAccountDevices devices={removedDevices} localDeviceId={localDeviceId} onRestore={onRestore} /> : null}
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
 * Loads the hosted account device ledger and adds this device when it is missing or
 * listed under an old name: other devices hide an offline device that is not on it. Returns an empty ready=false state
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
  // One attempt per id and name: a refusal changes the denial, which loads the list again.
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
      const { name } = accountDeviceProfile();
      const attempt = `${localDeviceId} ${name}`;
      if (cancelled || !localDeviceId || registered.current === attempt
        || list.devices.some((device) => device.deviceId === localDeviceId && device.name === name)) return list;
      registered.current = attempt;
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
      setMessage("");
    },
    restore: async (deviceId) => {
      show(await restoreAccountDevice(deviceId));
      setMessage("");
    },
  };
}
