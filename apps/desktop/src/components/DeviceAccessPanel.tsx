import { useState, type ReactNode } from "react";
import { Monitor, RotateCcw, Smartphone, Trash2, Unplug } from "lucide-react";
import { AlertDialog, AlertDialogPopup, Badge, Button, DialogBody, DialogDescription, DialogFooter, DialogHeader, DialogTitle, SettingsFooter, SettingsSection, Spinner } from "../design/index.js";
import type { PairedDeviceRecord } from "@assistant/core/browser";

export interface DeviceAccessRow {
  id: string;
  name: string;
  phone?: boolean;
  state?: "Connected" | "Online" | "Offline" | "Unknown";
  local?: boolean;
  access?: PairedDeviceRecord;
  action?: ReactNode;
}

export function DeviceAccessPanel({
  hostReady,
  startupFailure,
  pairedDevices,
  onRevoke,
  onRestore,
  onRemove,
  compact = false,
  devices,
  actionError,
  notices = [],
}: {
  hostReady: boolean;
  startupFailure?: string;
  pairedDevices: PairedDeviceRecord[];
  onRevoke?(deviceId: string): Promise<void>;
  onRestore?(deviceId: string, expectedRevokedAt: string): Promise<void>;
  onRemove?(deviceId: string): Promise<void>;
  compact?: boolean;
  devices?: DeviceAccessRow[];
  actionError?: string;
  /** Standing problems the user has to act on. */
  notices?: readonly string[];
}) {
  const active = pairedDevices.filter((device) => !device.revokedAt);
  const rows: DeviceAccessRow[] = devices ?? pairedDevices.map(device => ({
    id: device.deviceId, name: device.deviceId, phone: true, access: device,
  }));
  const [decision, setDecision] = useState<PairedDeviceRecord | null>(null);
  const [removeTarget, setRemoveTarget] = useState<{ id: string; name: string } | null>(null);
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

  function chooseRemove(target: { id: string; name: string }) {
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
    if (!removeTarget || busy || !onRemove) return;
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
    <SettingsSection title={devices ? "Your devices" : "Authorized devices"} aria-label="Device access"
      headerAction={<Badge variant="secondary" aria-label={devices ? `${rows.length} devices` : `${active.length} active`}>{devices ? rows.length : active.length}</Badge>}>
      {!hostReady ? (
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          {startupFailure ? null : <Spinner />}
          <p role="status">{startupFailure || "Checking devices…"}</p>
        </div>
      ) : null}
      {rows.map(({ id, name, phone, local, state, access, action }) => {
        const Icon = phone ? Smartphone : Monitor;
        return <div key={id} data-flush className="flex min-h-14 flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3">
          <Icon className="size-4 shrink-0 text-muted-foreground" strokeWidth={1.75} aria-hidden="true" />
          <div className="grid min-w-24 flex-1 gap-0.5">
            <span className={devices ? "text-sm font-medium [overflow-wrap:anywhere]" : "truncate font-mono text-xs"}>{name}</span>
            {local ? <span className="text-xs text-muted-foreground">This computer</span> : null}
          </div>
          {state ? <Badge variant={state === "Connected" ? "success" : "secondary"}>{state}</Badge> : null}
          {access?.revokedAt ? <Badge variant="outline">{devices ? "Access revoked" : "Revoked"}</Badge> : null}
          {action}
          {access && onRevoke && onRestore ? <Button
            aria-label={access.revokedAt ? `Allow access again for ${name}` : `Revoke ${name}`}
            title={access.revokedAt ? "Allow access again on this computer" : "Revoke access on this computer"}
            size={access.revokedAt && !compact ? "sm" : "icon-sm"}
            variant={access.revokedAt ? "outline" : "ghost-muted"}
            disabled={busy}
            onClick={() => choose(access)}
          >
            {access.revokedAt ? <RotateCcw aria-hidden="true" /> : <Unplug aria-hidden="true" />}
            {access.revokedAt && !compact ? "Allow access again" : null}
          </Button> : null}
          {Boolean(onRemove) && !local && state === "Offline" ? <Button
            aria-label={`Remove ${name}`}
            title="Remove offline device"
            size="icon-sm"
            variant="ghost-muted"
            disabled={busy}
            onClick={() => chooseRemove({ id, name })}
          >
            <Trash2 aria-hidden="true" />
          </Button> : null}
        </div>;
      })}
      {notices.map(notice => <p key={notice} role="alert" className="text-sm text-destructive-foreground">{notice}</p>)}
      {hostReady && !rows.length ? <p className="text-sm text-muted-foreground">No other devices yet. Sign in on another device to add it.</p> : null}
      {actionError ? <SettingsFooter status={<span role="alert">{actionError}</span>} /> : null}
      {status ? <SettingsFooter status={<span role="status">{status}</span>} /> : null}
      <AlertDialog open={Boolean(decision)} onOpenChange={(open) => { if (!open && !busy) setDecision(null); }}>
        <AlertDialogPopup>
          <DialogHeader className="pe-6">
            <DialogTitle>{restoring ? "Allow device access again?" : "Revoke device access?"}</DialogTitle>
            <DialogDescription>
              {restoring ? "This device will be able to access shared chats and send requests to this host again." : "This device will lose access to shared chats and requests on this host. You can allow access again from Devices."}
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
            <DialogTitle>Remove offline device?</DialogTitle>
            <DialogDescription>
              Forgets this offline device on this computer. When it connects again, it reappears and pairs again automatically.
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
