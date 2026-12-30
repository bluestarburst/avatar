import { useState } from "react";
import { Circle } from "lucide-react";
import type { BrowserAccountDevice } from "@assistant/core/browser";
import { AccountDeviceRoster, Button, SettingsSection, type AccountDeviceRow } from "@assistant/ui";
import type { UiDevice } from "../uiState.js";

/**
 * Every signed-in device, once. The account ledger names them and presence says how each is doing.
 * Without the ledger the list is presence alone, and removing a device only hides it on this phone
 * until it comes online again.
 */
export function DevicesSettings({ devices, accountDevices = [], account, localDeviceId, enrolledHostDeviceId, forgotten = [], onRemove }: {
  devices: readonly UiDevice[];
  accountDevices?: readonly BrowserAccountDevice[];
  /** The hosted account ledger. Offline OpenRTC presence ghosts outside it stay hidden. */
  account?: {
    devices: readonly AccountDeviceRow[];
    removedDevices: readonly (AccountDeviceRow & { removedAt: string })[];
    notice?: string;
    onRemove(deviceId: string): Promise<void>;
    onRestore(deviceId: string): Promise<void>;
  };
  localDeviceId?: string;
  enrolledHostDeviceId?: string;
  forgotten?: readonly string[];
  onRemove?(deviceId: string): Promise<void>;
}) {
  const [confirming, setConfirming] = useState<string>();
  const [removing, setRemoving] = useState<string>();
  const [error, setError] = useState("");
  const online = new Set(devices.map((device) => device.id));
  const hidden = new Set(forgotten);
  const otherDevices = accountDevices.filter((device) => {
    if (device.deviceId === localDeviceId || online.has(device.deviceId) || online.has(device.openRtcDeviceId)) return false;
    if (hidden.has(device.deviceId) || hidden.has(device.openRtcDeviceId)) return false;
    return true;
  });
  const statusOf = (device: UiDevice) => `${device.routable ? device.status : "reachable"}${device.id === enrolledHostDeviceId ? " · answering chats" : ""}`;

  async function remove(deviceId: string) {
    if (!onRemove) return;
    setRemoving(deviceId);
    setError("");
    try {
      await onRemove(deviceId);
      setConfirming(undefined);
    } catch (nextError) {
      setError(nextError instanceof Error ? nextError.message : String(nextError));
    } finally {
      setRemoving(undefined);
    }
  }

  // An empty ledger is one that failed to load: it always holds this phone.
  if (account?.devices.length) {
    const aliases = new Map(accountDevices.map((device) => [device.openRtcDeviceId, device.deviceId]));
    const listed = new Set(account.devices.map((device) => aliases.get(device.deviceId) ?? device.deviceId));
    const status = new Map([
      ...accountDevices.filter((device) => device.online).map((device) => [device.deviceId, "online"] as const),
      ...devices.map((device) => [aliases.get(device.id) ?? device.id, statusOf(device)] as const),
    ]);
    const others = [
      ...devices.map((device) => ({ deviceId: aliases.get(device.id) ?? device.id, name: device.name })),
      ...otherDevices.filter((device) => device.online).map((device) => ({ deviceId: device.deviceId, name: device.displayName })),
    ].filter((device) => device.deviceId !== localDeviceId && !listed.has(device.deviceId));
    return <AccountDeviceRoster {...account} others={others} localDeviceId={localDeviceId}
      statusOf={(id) => status.get(aliases.get(id) ?? id)} />;
  }

  return <SettingsSection title="Your devices">
    {account?.notice ? <p role="alert" className="text-sm text-destructive-foreground [overflow-wrap:anywhere]">{account.notice}</p> : null}
    {devices.length === 0 && otherDevices.length === 0
      ? <p className="text-xs text-muted-foreground">No devices connected yet.</p>
      : <div data-flush className="grid">
        {devices.map((device) => <div key={device.id} className="flex min-h-14 items-center gap-3 px-5 py-3 text-left text-foreground">
          <Circle className={`size-2.5 shrink-0 ${device.hasLlm ? "fill-emerald-500 text-emerald-500" : "fill-muted-foreground/50 text-muted-foreground/50"}`} aria-hidden="true" />
          <span className="grid min-w-0 flex-1 gap-0.5">
            <strong className="block truncate text-sm font-medium leading-5 text-foreground">{device.name}</strong>
            <span className="text-xs text-muted-foreground">{statusOf(device)}</span>
          </span>
        </div>)}
        {otherDevices.map((device) => <div key={device.deviceId} className="grid gap-2 px-5 py-3 text-foreground">
          <div className="flex min-h-8 items-center gap-3">
            <Circle className="size-2.5 shrink-0 text-muted-foreground/50" aria-hidden="true" />
            <span className="grid min-w-0 flex-1 gap-0.5">
              <strong className="block truncate text-sm font-medium leading-5 text-foreground">{device.displayName}</strong>
              <span className="text-xs text-muted-foreground">{device.online ? "online" : "offline"}</span>
            </span>
            {onRemove && !device.online && confirming !== device.deviceId
              ? <Button type="button" variant="ghost" size="sm" onClick={() => { setError(""); setConfirming(device.deviceId); }}>Remove</Button>
              : null}
          </div>
          {!device.online && confirming === device.deviceId ? <div role="group" aria-label={`Remove ${device.displayName}`} className="grid gap-2 rounded-lg bg-muted/50 p-3">
            <p className="text-xs text-muted-foreground">Hide {device.displayName} on this phone until it comes online again?</p>
            <div className="flex justify-end gap-2">
              <Button type="button" variant="ghost" size="sm" onClick={() => setConfirming(undefined)}>Cancel</Button>
              <Button type="button" variant="destructive" size="sm" disabled={removing === device.deviceId}
                onClick={() => void remove(device.deviceId)}>{removing === device.deviceId ? "Removing…" : "Remove device"}</Button>
            </div>
          </div> : null}
        </div>)}
      </div>}
    {error ? <p role="alert" className="text-xs text-destructive [overflow-wrap:anywhere]">{error}</p> : null}
  </SettingsSection>;
}
