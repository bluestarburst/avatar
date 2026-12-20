import { useState } from "react";
import { Circle } from "lucide-react";
import type { BrowserAccountDevice } from "@assistant/core/browser";
import { Button, SettingsSection } from "@assistant/ui";
import type { UiDevice } from "../uiState.js";

/**
 * Every signed-in device on the account. Online devices come from presence; offline ones from the
 * durable account ledger (or remembered presence when the ledger is unavailable). A removed device
 * is hidden on this phone until it comes online again.
 */
export function DevicesSettings({ devices, accountDevices = [], accountLedgerIds, localDeviceId, enrolledHostDeviceId, forgotten = [], onRemove }: {
  devices: readonly UiDevice[];
  accountDevices?: readonly BrowserAccountDevice[];
  /** Hosted account ledger ids. When set, offline OpenRTC presence ghosts outside it stay hidden. */
  accountLedgerIds?: readonly string[];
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
  const ledger = accountLedgerIds ? new Set(accountLedgerIds) : null;
  const otherDevices = accountDevices.filter((device) => {
    if (device.deviceId === localDeviceId || online.has(device.deviceId) || online.has(device.openRtcDeviceId)) return false;
    if (hidden.has(device.deviceId) || hidden.has(device.openRtcDeviceId)) return false;
    if (device.online) return true;
    if (ledger) return ledger.has(device.deviceId) || ledger.has(device.openRtcDeviceId);
    // Without the cloud ledger, keep offline presence so the user can hide a real device.
    return true;
  });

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

  return <SettingsSection title="Devices" description="Every signed-in device. Remove an offline device here; revoke access on a computer.">
    {devices.length === 0 && otherDevices.length === 0
      ? <p className="text-xs text-muted-foreground">No devices connected yet.</p>
      : <div data-flush className="divide-y divide-border">
        {devices.map((device) => <div key={device.id} className="flex min-h-14 items-center gap-3 px-4 py-3 text-left text-foreground">
          <Circle className={`size-2.5 shrink-0 ${device.hasLlm ? "fill-emerald-500 text-emerald-500" : "fill-muted-foreground/50 text-muted-foreground/50"}`} aria-hidden="true" />
          <span className="grid min-w-0 flex-1 gap-0.5">
            <strong className="block truncate text-sm font-medium leading-5 text-foreground">{device.name}</strong>
            <span className="text-xs text-muted-foreground">{device.routable ? device.status : "reachable"}{device.id === enrolledHostDeviceId ? " · answering chats" : ""}</span>
          </span>
        </div>)}
        {otherDevices.map((device) => <div key={device.deviceId} className="grid gap-2 px-4 py-3 text-foreground">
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
