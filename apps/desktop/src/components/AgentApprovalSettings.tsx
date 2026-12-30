import { useEffect, useRef, useState } from "react";
import { Button, Notice, SettingsFooter, SettingsRow, SettingsSection, ToggleField } from "../design/index.js";
import type { HarnessAdapter, HermesModelsResult } from "@assistant/adapters/browser";

/** Hermes owns the persisted approval mode; this form only projects and changes it. */
export function AgentApprovalSettings({ harness }: { harness?: HarnessAdapter | null }) {
  const [snapshot, setSnapshot] = useState<HermesModelsResult["approvals"]>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [failed, setFailed] = useState(false);
  const pending = useRef(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    void read();
    return () => { alive.current = false; };
  }, [harness]);
  async function read() {
    if (!harness?.manageModels || pending.current) return;
    pending.current = true; setBusy(true);
    try {
      const result = await harness.manageModels({ operation: "approvals_read" });
      if (result.status !== "ok" || !result.approvals) throw new Error(result.reason ?? "Hermes permissions are unavailable. Try again when setup finishes.");
      if (alive.current) { setSnapshot(result.approvals); setMessage(""); setFailed(false); }
    } catch (error) { if (alive.current) { setFailed(true); setMessage(error instanceof Error ? error.message : "Could not read permissions."); } }
    finally { pending.current = false; if (alive.current) setBusy(false); }
  }
  async function save(mode: "smart" | "manual" | "off") {
    if (!harness?.manageModels || !snapshot || pending.current) return;
    pending.current = true; setBusy(true); setMessage(""); setFailed(false);
    try {
      const result = await harness.manageModels({ operation: "approvals_save", mode, expectedRevision: snapshot.revision });
      if (result.status !== "ok" || !result.approvals) throw new Error(result.reason ?? "Hermes could not save permissions. Reload to check the current setting.");
      if (alive.current) { setSnapshot(result.approvals); setMessage(mode === "off" ? "Avatar won’t ask from now on. Requests already waiting still need your answer." : mode === "smart" ? "Avatar will ask only when something looks risky." : "Avatar will ask before each flagged command."); }
    } catch (error) { if (alive.current) { setFailed(true); setMessage(error instanceof Error ? error.message : "Could not save permissions."); } }
    finally { pending.current = false; if (alive.current) setBusy(false); }
  }
  return <SettingsSection title="Approvals">
    {snapshot?.alwaysAllow ? <div><Notice variant="warning" role="note" title="Avatar isn’t asking before it acts." /></div> : null}
    {snapshot ? <>
      <ToggleField label="Auto-approve safe commands" description="Recommended. Avatar still asks about anything risky." selected={snapshot.mode === "smart"} disabled={busy || snapshot.alwaysAllow} onChange={value => void save(value ? "smart" : "manual")} />
      <ToggleField label="Always approve agent actions" description="Dangerous. Avatar can run code, delete files and use your accounts without asking, and it can make mistakes." selected={snapshot.alwaysAllow} disabled={busy} onChange={value => void save(value ? "off" : "smart")} />
    </> : <SettingsRow title="Permissions" status={<span role="status" className={busy ? "animate-pulse motion-reduce:animate-none" : undefined}>{busy ? "Loading…" : "Available when Avatar finishes starting."}</span>} />}
    <SettingsFooter status={<>
      {snapshot?.mixed ? <span className="block">Your profiles use different settings. Changing one here applies to all of them.</span> : null}
      {message ? <span role="status" className="block text-foreground">{message}</span> : null}
    </>}>
      {failed ? <Button variant="ghost" disabled={busy} onClick={() => void read()}>Reload permissions</Button> : null}
    </SettingsFooter>
  </SettingsSection>;
}
