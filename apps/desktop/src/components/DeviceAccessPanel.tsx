import { useState } from "react";
import { Monitor, MoreHorizontal, RotateCcw, Smartphone, Trash2, Unplug } from "lucide-react";
import { RemovedAccountDevices, type AccountDeviceRow } from "@assistant/ui";
import { AlertDialog, AlertDialogPopup, Badge, Button, DialogBody, DialogDescription, DialogFooter, DialogHeader, DialogTitle, Menu, MenuItem, MenuPopup, MenuTrigger, SettingsFooter, SettingsSection, Spinner } from "../design/index.js";
import type { PairedDeviceRecord } from "@assistant/core/browser";

export interface DeviceAccessRow {
  id: string;
  name: string;
  phone?: boolean;
  state?: "Connected" | "Online" | "Offline" | "Unknown";
  local?: boolean;
  access?: PairedDeviceRecord;
  /** Second line of the row. */
  detail?: string;
  /** The device's id on the account. Removing it then removes it everywhere, not only here. */
  accountId?: string;
}

/** One row per device. What can be done to a device sits in its menu, and every choice is confirmed. */
export function DeviceAccessPanel({
  hostReady,
  startupFailure,
  devices: rows,
  account,
  localDeviceId,
  onRevoke,
  onRestore,
  onRemove,
  notices = [],
}: {
  hostReady: boolean;
  startupFailure?: string;
  devices: DeviceAccessRow[];
  account?: {
    removedDevices: readonly (AccountDeviceRow & { removedAt: string })[];
    onRemove(deviceId: string): Promise<void>;
    onRestore(deviceId: string): Promise<void>;
  };
  localDeviceId?: string;
  onRevoke?(deviceId: string): Promise<void>;
  onRestore?(deviceId: string, expectedRevokedAt: string): Promise<void>;
  /** Forgets an offline device on this computer only. For devices no account lists. */
  onRemove?(deviceId: string): Promise<void>;
  /** Standing problems the user has to act on. */
  notices?: readonly string[];
}) {
  const [decision, setDecision] = useState<PairedDeviceRecord | null>(null);
  const [removeTarget, setRemoveTarget] = useState<Pick<DeviceAccessRow, "id" | "name" | "accountId"> | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const restoring = Boolean(decision?.revokedAt);

  function choose(device: PairedDeviceRecord) {
    setError("");
    setStatus("");
    setRemoveTarget(null);
    setDecision(device);
  }

  function chooseRemove(target: Pick<DeviceAccessRow, "id" | "name" | "accountId">) {
    setError("");
    setStatus("");
    setDecision(null);
    setRemoveTarget(target);
  }

  async function confirm() {
    if (!decision || busy || !onRevoke || !onRestore) return;
    setBusy(true);
    setError("");
    try {
      if (decision.revokedAt) {
        await onRestore(decision.deviceId, decision.revokedAt);
        setStatus("Access allowed. Reopen Avatar on that device to reconnect.");
      } else {
        await onRevoke(decision.deviceId);
        setStatus("Device access revoked. You can allow access again here.");
      }
      setDecision(null);
    } catch (error) {
      setError(error instanceof Error ? error.message : "Device access could not be updated. Try again.");
    } finally {
      setBusy(false);
    }
  }

  async function confirmRemove() {
    if (!removeTarget || busy) return;
    if (account && removeTarget.accountId) {
      setBusy(true);
      setError("");
      try {
        await account.onRemove(removeTarget.accountId);
        setStatus(`${removeTarget.name} was removed.`);
        setRemoveTarget(null);
      } catch (error) {
        setError(error instanceof Error ? error.message : "That device could not be removed. Try again.");
      } finally {
        setBusy(false);
      }
      return;
    }
    if (!onRemove) return;
    const current = rows.find((row) => row.id === removeTarget.id);
    if (!current || current.local || current.state !== "Offline") {
      setError("Only offline devices can be removed.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      await onRemove(removeTarget.id);
      setStatus("Offline device removed. It will reappear if it connects again.");
      setRemoveTarget(null);
    } catch (error) {
      setError(error instanceof Error ? error.message : "Offline device could not be removed. Try again.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <SettingsSection title="Your devices" aria-label="Your devices">
      {notices.map(notice => <p key={notice} role="alert" className="text-sm text-destructive-foreground">{notice}</p>)}
      {!hostReady ? (
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          {startupFailure ? null : <Spinner />}
          <p role="status">{startupFailure || "Checking devices…"}</p>
        </div>
      ) : null}
      {rows.map(({ id, name, phone, local, state, access, detail, accountId }) => {
        const Icon = phone ? Smartphone : Monitor;
        const changesAccess = Boolean(access && onRevoke && onRestore);
        const removable = !local && (account && accountId ? true : Boolean(onRemove) && state === "Offline");
        return <div key={id} data-flush data-device={id} className="flex min-h-14 flex-wrap items-center gap-x-3 gap-y-2 px-5 py-2.5">
          <Icon className="size-4 shrink-0 text-muted-foreground" strokeWidth={1.75} aria-hidden="true" />
          <div className="grid min-w-24 flex-1 gap-0.5">
            <span className="text-sm font-medium [overflow-wrap:anywhere]">{name}</span>
            {local || detail ? <span className="text-xs text-muted-foreground">{local ? "This computer" : detail}</span> : null}
          </div>
          {access?.revokedAt ? <Badge variant="outline">Access revoked</Badge> : null}
          {state ? <Badge variant={state === "Connected" ? "success" : "secondary"}>{state}</Badge> : null}
          {changesAccess || removable ? <Menu>
            <MenuTrigger render={<Button variant="ghost-muted" size="icon-sm" aria-label={`Options for ${name}`} disabled={busy} />}>
              <MoreHorizontal aria-hidden="true" />
            </MenuTrigger>
            <MenuPopup align="end">
              {changesAccess ? <MenuItem onClick={() => choose(access!)}>
                {access!.revokedAt ? <><RotateCcw aria-hidden="true" />Allow access again</> : <><Unplug aria-hidden="true" />Revoke access</>}
              </MenuItem> : null}
              {removable ? <MenuItem variant="destructive" onClick={() => chooseRemove({ id, name, accountId })}><Trash2 aria-hidden="true" />Remove</MenuItem> : null}
            </MenuPopup>
          </Menu> : local ? null : <span className="size-8" aria-hidden="true" />}
        </div>;
      })}
      {hostReady && !rows.length ? <p className="text-sm text-muted-foreground">No other devices yet. Sign in on another device to add it.</p> : null}
      {status ? <SettingsFooter status={<span role="status">{status}</span>} /> : null}
      {account ? <RemovedAccountDevices devices={account.removedDevices} localDeviceId={localDeviceId} onRestore={account.onRestore} /> : null}
      <AlertDialog open={Boolean(decision)} onOpenChange={(open) => { if (!open && !busy) setDecision(null); }}>
        <AlertDialogPopup>
          <DialogHeader className="pe-6">
            <DialogTitle>{restoring ? "Allow device access again?" : "Revoke device access?"}</DialogTitle>
            <DialogDescription>
              {restoring ? "This device will be able to open shared chats and send requests to all your computers again." : "This device will lose access to shared chats and requests on all your computers. You can allow access again from Devices."}
            </DialogDescription>
          </DialogHeader>
          <DialogBody className="gap-2">
            <p className="font-mono text-xs text-muted-foreground [overflow-wrap:anywhere]">{decision?.deviceId}</p>
            {error ? <p role="alert" className="text-xs text-destructive-foreground">{error}</p> : null}
          </DialogBody>
          <DialogFooter>
            <Button variant="ghost" disabled={busy} onClick={() => setDecision(null)}>Cancel</Button>
            <Button variant={restoring ? "default" : "destructive"} disabled={busy} onClick={() => void confirm()}>{busy ? "Saving…" : restoring ? "Allow access again" : "Revoke access"}</Button>
          </DialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
      <AlertDialog open={Boolean(removeTarget)} onOpenChange={(open) => { if (!open && !busy) setRemoveTarget(null); }}>
        <AlertDialogPopup>
          <DialogHeader className="pe-6">
            <DialogTitle>{removeTarget?.accountId ? "Remove this device?" : "Remove offline device?"}</DialogTitle>
            <DialogDescription>
              {removeTarget?.accountId
                ? "It leaves your account and loses access right away. You can restore it later under Removed devices."
                : "Forgets this offline device on this computer. When it connects again, it reappears and pairs again automatically."}
            </DialogDescription>
          </DialogHeader>
          <DialogBody className="gap-2">
            {removeTarget ? <p className="text-sm font-medium [overflow-wrap:anywhere]">{removeTarget.name}</p> : null}
            <p className="font-mono text-xs text-muted-foreground [overflow-wrap:anywhere]">{removeTarget?.id}</p>
            {error ? <p role="alert" className="text-xs text-destructive-foreground">{error}</p> : null}
          </DialogBody>
          <DialogFooter>
            <Button variant="ghost" disabled={busy} onClick={() => setRemoveTarget(null)}>Cancel</Button>
            <Button variant="destructive" disabled={busy} onClick={() => void confirmRemove()}>{busy ? "Removing…" : "Remove device"}</Button>
          </DialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </SettingsSection>
  );
}
