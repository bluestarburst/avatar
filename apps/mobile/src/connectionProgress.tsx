import { useEffect, useState } from "react";
import type { BrowserMeshSnapshot } from "@assistant/core/browser";

type ConnectionView = Pick<BrowserMeshSnapshot, "meshStatus" | "accountDevices"> & {
  workspaceStatus: "syncing" | "current" | "offline" | "error";
  enrollmentStatus: "unenrolled" | "enrolling" | "enrolled" | "error";
  enrolledHostDeviceId?: string;
  connectionMessage?: string;
};

/**
 * What the phone is doing to get its messages up to date, or undefined when it is not trying:
 * up to date, failed, or the computer is off. OpenRTC owns the connection, so this only words
 * its own coordination state and roster.
 */
export function connectionProgress(view: ConnectionView): string | undefined {
  if (view.workspaceStatus === "syncing") return "Syncing messages…";
  if (view.workspaceStatus !== "offline") return undefined;
  if (view.enrollmentStatus === "enrolling") return "Connecting to your computer…";
  // Before OpenRTC reports anything the app is still starting, unless starting already failed.
  if (!view.meshStatus) return view.connectionMessage ? undefined : "Reconnecting…";
  if (view.meshStatus.state === "parked") return undefined;
  if (view.meshStatus.state !== "ready" || !view.accountDevices) return "Reconnecting…";
  const host = view.accountDevices.find((device) => device.deviceId === view.enrolledHostDeviceId);
  return host?.online ? `Reconnecting to ${host.displayName}…` : undefined;
}

/** A sync this short is over before a line about it could be read. */
const APPEAR_AFTER_MS = 400;
/** Long enough to read as finishing, not flickering. */
const LEAVE_AFTER_MS = 300;

/** Shows progress at once on launch, and later only when it lasts. */
export function useSteadyProgress(progress: string | undefined): string | undefined {
  const [shown, setShown] = useState(progress);
  useEffect(() => {
    if (progress === shown) return;
    const wait = !shown ? APPEAR_AFTER_MS : progress ? 0 : LEAVE_AFTER_MS;
    const timer = setTimeout(() => setShown(progress), wait);
    return () => clearTimeout(timer);
  }, [progress, shown]);
  return shown;
}

export function ConnectionProgress({ label }: { label: string }) {
  return (
    <div className="mobile-connection-progress" role="status">
      <span className="mobile-connection-spinner" aria-hidden="true" />
      <span key={label} className="mobile-connection-label">{label}</span>
    </div>
  );
}
