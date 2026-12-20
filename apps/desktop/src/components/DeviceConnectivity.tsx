import { useEffect, useRef } from "react";
import { Laptop, RotateCw, Smartphone } from "lucide-react";
import { Badge, Button, Dialog, DialogBody, DialogDescription, DialogFooter, DialogHeader, DialogPopup, DialogTitle, Spinner } from "../design/index.js";
import { appToastQueue } from "../appToasts.js";
import {
  deviceToastEvents,
  deviceToastGraceMs,
  type DeviceConnectivity,
  type DevicePeerState,
  type DevicePeerView,
} from "../deviceConnectivity.js";

const STATE_LABEL: Record<DevicePeerState, string> = { connected: "Connected", connecting: "Connecting", offline: "Offline" };

function PeerRow({ name, state, phone }: { name: string; state: DevicePeerState | "local"; phone?: boolean }) {
  const Icon = phone ? Smartphone : Laptop;
  return (
    <li className="flex min-h-11 items-center gap-2.5 py-1.5">
      <Icon className="size-4 shrink-0 text-muted-foreground" strokeWidth={1.75} aria-hidden="true" />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm">{name}</span>
      </span>
      {state === "local"
        ? <Badge variant="outline">This device</Badge>
        : <Badge variant={state === "connected" ? "success" : "outline"} aria-label={`${name}: ${STATE_LABEL[state]}`}>
          {state === "connecting" ? <Spinner className="size-3" /> : <span className={`size-1.5 rounded-full ${state === "connected" ? "bg-success" : "bg-muted-foreground"}`} aria-hidden="true" />}
          {STATE_LABEL[state]}
        </Badge>}
    </li>
  );
}

function guidance(connectivity: DeviceConnectivity): string | undefined {
  switch (connectivity.summary) {
    case "failed":
      return connectivity.failure ?? "Device sync couldn't start on this computer. Retry, or check your connection.";
    case "solo":
      return connectivity.peers.length ? "Your other devices are offline. They reconnect when they're opened." : "Sign in to Avatar on another device to use it here.";
    default:
      return undefined;
  }
}

export function DevicesDialog({ open, onOpenChange, connectivity, retrying, onRetry, onManage }: {
  open: boolean;
  onOpenChange(open: boolean): void;
  connectivity: DeviceConnectivity;
  retrying: boolean;
  onRetry(): void;
  onManage(): void;
}) {
  const note = guidance(connectivity);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup size="sm" closeLabel="Close devices">
        <DialogHeader>
          <DialogTitle>Devices</DialogTitle>
          <DialogDescription>{connectivity.label}</DialogDescription>
        </DialogHeader>
        <DialogBody>
          <ul className="divide-y divide-border" aria-label="Devices">
            <PeerRow name={connectivity.localName} state="local" />
            {connectivity.peers.map(peer => (
              <PeerRow key={peer.deviceId} name={peer.name} state={peer.state} phone={peer.phone} />
            ))}
          </ul>
          {note ? <p role="status" className="mt-3 text-sm text-muted-foreground">{note}</p> : null}
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" onClick={onManage}>Manage devices</Button>
          {connectivity.canRetry ? (
            <Button onClick={onRetry} disabled={retrying} aria-busy={retrying}>
              {retrying ? <Spinner className="size-3.5" /> : <RotateCw aria-hidden="true" />}
              {retrying ? "Retrying…" : "Retry connection"}
            </Button>
          ) : null}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

/**
 * Raise toasts for settled transitions only. The timer here is presentation
 * debounce: it never triggers a connection attempt.
 */
export function useDeviceConnectionToasts(connectivity: DeviceConnectivity, actions: { onRetry(): void; onOpenDevices(): void }) {
  const stable = useRef<DeviceConnectivity | null>(null);
  const warning = useRef<string | undefined>(undefined);
  const actionsRef = useRef(actions);
  actionsRef.current = actions;
  const signature = `${connectivity.summary}|${connectivity.peers.map(peer => `${peer.deviceId}:${peer.state}`).join(",")}`;
  const latest = useRef(connectivity);
  latest.current = connectivity;

  useEffect(() => {
    if (!stable.current) {
      stable.current = latest.current;
      return;
    }
    const timer = setTimeout(() => {
      const next = latest.current;
      const events = deviceToastEvents(stable.current, next);
      stable.current = next;
      for (const event of events) {
        const closeWarning = () => { if (warning.current) appToastQueue.close(warning.current); warning.current = undefined; };
        switch (event.kind) {
          case "sync-failed":
            closeWarning();
            warning.current = appToastQueue.add({
              title: "Device sync couldn't start",
              description: event.failure ?? "Other devices can't reach this computer right now.",
              variant: "danger",
              ...(event.canRetry ? { actionProps: { children: "Retry", onPress: () => actionsRef.current.onRetry() } } : {}),
            }, { timeout: 0 });
            break;
          case "sync-restored":
            closeWarning();
            appToastQueue.add({ title: "Device sync is back", variant: "success" }, { timeout: 4_000 });
            break;
          case "peer-connected":
            appToastQueue.add({ title: `${event.name} connected`, variant: "default" }, { timeout: 3_000 });
            break;
          case "peer-disconnected":
            appToastQueue.add({
              title: `${event.name} disconnected`,
              variant: "default",
              actionProps: { children: "Devices", onPress: () => actionsRef.current.onOpenDevices() },
            }, { timeout: 6_000 });
            break;
        }
      }
    }, deviceToastGraceMs(stable.current));
    return () => clearTimeout(timer);
  }, [signature]);

  useEffect(() => () => { if (warning.current) appToastQueue.close(warning.current); }, []);
}
