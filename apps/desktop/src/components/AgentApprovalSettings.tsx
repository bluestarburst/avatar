import { useEffect, useRef, useState } from "react";
import { Button, Notice, SettingsFooter, SettingsRow, SettingsSection, ToggleField } from "../design/index.js";
import type { HarnessAdapter, HermesModelsResult } from "@assistant/adapters/browser";

/** Hermes owns the persisted approval mode; this form only projects and changes it. */
export function AgentApprovalSettings({ harness }: { harness?: HarnessAdapter | null }) {
  const [snapshot, setSnapshot] = useState<HermesModelsResult["approvals"]>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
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
      if (alive.current) { setSnapshot(result.approvals); setMessage(""); }
    } catch (error) { if (alive.current) setMessage(error instanceof Error ? error.message : "Could not read permissions."); }
    finally { pending.current = false; if (alive.current) setBusy(false); }
  }
  async function save(mode: "smart" | "manual" | "off") {
    if (!harness?.manageModels || !snapshot || pending.current) return;
    pending.current = true; setBusy(true); setMessage("");
    try {
      const result = await harness.manageModels({ operation: "approvals_save", mode, expectedRevision: snapshot.revision });
      if (result.status !== "ok" || !result.approvals) throw new Error(result.reason ?? "Hermes could not save permissions. Reload to check the current setting.");
      if (alive.current) { setSnapshot(result.approvals); setMessage(mode === "off" ? "Always Allow is enabled for this host’s Hermes profiles." : mode === "smart" ? "Hermes will approve safe commands and ask when uncertain." : "Hermes will ask before flagged commands and scripts."); }
    } catch (error) { if (alive.current) setMessage(error instanceof Error ? error.message : "Could not save permissions."); }
    finally { pending.current = false; if (alive.current) setBusy(false); }
  }
  return <SettingsSection title="Agent permissions" description="Control approvals on this computer.">
    <div><Notice variant="warning" role="note" title="Always Allow is dangerous.">
      The agent can run code, change or delete files, and act through connected accounts without asking. Untrusted content or model mistakes can cause data loss or unwanted actions. Enable this only on a host you trust and supervise. Hermes safety blocks and OS permissions still apply.
    </Notice></div>
    {snapshot ? <>
      <ToggleField label="Auto-approve safe commands" description="Recommended. Hermes reviews flagged commands and scripts, approves low-risk operations, and asks when uncertain. Risky operations remain guarded. Uses your Hermes approval-review model." selected={snapshot.mode === "smart"} disabled={busy || snapshot.alwaysAllow} onChange={value => void save(value ? "smart" : "manual")} />
      <ToggleField label="Always approve agent actions" description="Persistent on this host. Turn off to restore smart review. Requests already waiting still need a decision." selected={snapshot.alwaysAllow} disabled={busy} onChange={value => void save(value ? "off" : "smart")} />
    </> : <SettingsRow title="Permissions" status={<span role="status" className={busy ? "animate-pulse motion-reduce:animate-none" : undefined}>{busy ? "Loading Hermes permissions…" : "Permissions are unavailable until Hermes is ready."}</span>} />}
    <SettingsFooter status={<>
      {snapshot?.mixed ? <span className="block">Profiles have different approval modes. Changing a toggle applies its mode to all existing profiles on this host.</span> : null}
      {message ? <span role="status" className="block text-foreground">{message}</span> : null}
    </>}>
      <Button variant="ghost" disabled={busy} onClick={() => void read()}>Reload permissions</Button>
    </SettingsFooter>
  </SettingsSection>;
}
