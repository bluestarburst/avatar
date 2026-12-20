import { useEffect, useRef, useState } from "react";
import { Download, LoaderCircle, RefreshCw } from "lucide-react";
import type { HostMaintenanceRequest, HostMaintenanceResult } from "@assistant/core/conversation";
import { Button } from "./components.js";
import { SettingsFooter, SettingsSection } from "./settings.js";

export interface HostUpdatesSettingsProps {
  hostId: string;
  hostName: string;
  connected: boolean;
  remote?: boolean;
  request(request: HostMaintenanceRequest): Promise<HostMaintenanceResult>;
}

/** One UI for the local shell and paired web/iOS clients. Reconnect only reads
 * status; it never repeats a previous install or restart. */
export function HostUpdatesSettings({ hostId, hostName, connected, remote = false, request }: HostUpdatesSettingsProps) {
  const [result, setResult] = useState<HostMaintenanceResult>();
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [confirmation, setConfirmation] = useState<"update" | "restart">();
  const pending = useRef(false);
  const target = useRef(hostId);
  const generation = useRef(0);
  const previousHost = useRef(hostId);
  const mounted = useRef(true);
  const requestRef = useRef(request);
  requestRef.current = request;
  if (target.current !== hostId) { generation.current += 1; target.current = hostId; }

  async function perform(action: "check" | "status" | "update" | "restart" | "resume") {
    if (!connected || pending.current) return;
    const capturedTarget = hostId;
    const capturedGeneration = generation.current;
    const isCurrent = () => mounted.current && target.current === capturedTarget && generation.current === capturedGeneration;
    const capturedRequest = requestRef.current;
    const current = result;
    if (action === "update" && !current?.availableVersion) return;
    pending.current = true;
    setError("");
    setConfirmation(undefined);
    setBusy(action === "update" ? "Downloading and verifying the signed update…" : action === "restart" || action === "resume" ? "Preparing a safe restart…" : "Checking the host…");
    try {
      let next: HostMaintenanceResult;
      if (action === "update" || action === "restart") {
        const operationId = crypto.randomUUID();
        next = await capturedRequest(action === "update"
          ? { action: "prepare_update", operationId, issuedAtMs: Date.now(), expectedVersion: current!.availableVersion! }
          : { action: "prepare_restart", operationId, issuedAtMs: Date.now() });
        if (next.operationId !== operationId) throw new Error("The host returned a different update request.");
      } else if (action === "resume") {
        if (!current?.operationId || current.phase !== "ready") throw new Error("Refresh the host’s update status first.");
        next = current;
      } else next = await capturedRequest({ action });
      if (!isCurrent()) return;
      if ((action === "update" || action === "restart" || action === "resume") && next.phase === "ready" && next.operationId) {
        setResult(next);
        setBusy("Checking whether the host can restart safely…");
        // A correlated Ready reply is required before the client acknowledges
        // preparation. An uncertain timeout is never treated as permission.
        next = await capturedRequest({ action: "execute", operationId: next.operationId });
      }
      if (isCurrent()) setResult(next);
    } catch (cause) {
      if (isCurrent()) setError(cause instanceof Error ? cause.message : "Could not reach this host. Reconnect and refresh status.");
    } finally {
      if (isCurrent()) { pending.current = false; setBusy(""); }
    }
  }

  useEffect(() => {
    if (previousHost.current === hostId) return;
    previousHost.current = hostId;
    pending.current = false;
    setBusy("");
    setResult(undefined);
    setError("");
    setConfirmation(undefined);
  }, [hostId]);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    if (connected) void perform("status");
    // Status refresh follows the SDK's projected connection, with no retries.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hostId, connected]);

  const restarting = result?.phase === "restarting";
  return <SettingsSection title={remote ? "Host updates" : "App updates"} icon={RefreshCw}
    description={remote ? `Manage the running app on ${hostName}.` : "Install signed updates to this app."}>
    <div className="grid gap-1">
      {result ? <p className="text-sm font-medium leading-5 text-foreground [overflow-wrap:anywhere]">{result.product} · {result.currentVersion}{result.availableVersion ? ` → ${result.availableVersion}` : ""}</p> : null}
      <p role="status" aria-live="polite" className="flex min-h-5 items-start gap-2 text-xs text-muted-foreground [overflow-wrap:anywhere]">
        {busy ? <LoaderCircle aria-hidden="true" className="mt-0.5 size-4 shrink-0 animate-spin motion-reduce:animate-none" /> : null}
        <span>{!connected ? "Connect to your paired host to manage its app." : busy || result?.message || "Check for updates to this host’s running app."}</span>
      </p>
      {error ? <p role="alert" className="whitespace-pre-line text-xs text-destructive [overflow-wrap:anywhere]">{error}</p> : null}
    </div>
    {confirmation ? <div className="grid gap-3">
      <p className="text-sm text-foreground">{confirmation === "update" ? `Install ${result?.availableVersion} and restart ${hostName}?` : `Restart ${hostName}?`} {remote ? "This device will briefly disconnect." : "The app will briefly close."} Active tasks and voice sessions must finish first.</p>
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" disabled={Boolean(busy) || !connected} onClick={() => void perform(confirmation)}>{confirmation === "update" ? "Update and restart" : "Restart now"}</Button>
        <Button variant="ghost" size="sm" disabled={Boolean(busy)} onClick={() => setConfirmation(undefined)}>Cancel</Button>
      </div>
    </div> : <div className="flex flex-wrap items-center gap-2">
      <Button variant="outline" size="sm" disabled={!connected || Boolean(busy) || restarting} onClick={() => void perform("check")}>Check for updates</Button>
      {result?.availableVersion && result.phase !== "ready" ? <Button size="sm" disabled={!connected || Boolean(busy) || restarting} onClick={() => setConfirmation("update")}><Download className="size-4" aria-hidden="true" />Install {result.availableVersion}</Button> : null}
      {result?.phase === "ready" ? <Button size="sm" disabled={!connected || Boolean(busy)} onClick={() => void perform("resume")}>Restart to finish</Button> : <Button variant="outline" size="sm" disabled={!connected || Boolean(busy) || restarting} onClick={() => setConfirmation("restart")}>Restart {remote ? "host" : "app"}</Button>}
      <Button variant="ghost" size="sm" disabled={!connected || Boolean(busy)} onClick={() => void perform("status")}>Refresh status</Button>
    </div>}
    <SettingsFooter status={remote
      ? "Updates use the host’s release channel and signing key. A missed check leaves the host unchanged."
      : "After an update, Avatar refreshes managed Hermes and bundled engines. External runtimes are never auto-updated."} />
  </SettingsSection>;
}
