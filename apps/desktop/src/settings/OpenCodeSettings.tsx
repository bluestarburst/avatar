import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { DeviceRuntimeSnapshot } from "@assistant/core/browser";
import { Button, SettingsRow, SettingsSection, StatusText } from "../design/index.js";
import type { DeviceRuntimeClient } from "./deviceRuntimeClient.js";

/** OpenCode, the optional coding tool the Builder profile prefers when it is installed. */
export function OpenCodeSettings({ client, runtime, onSnapshot }: {
  client: DeviceRuntimeClient;
  runtime: DeviceRuntimeSnapshot | null;
  onSnapshot(snapshot: DeviceRuntimeSnapshot): void;
}) {
  const selected = runtime?.installations?.find(item => item.runtime === "opencode")?.selected;
  const [status, setStatus] = useState<{ installed: boolean; version?: string | null; acpReady?: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!client.local) return;
    void Promise.resolve(invoke<{ installed: boolean; version?: string | null; acpReady: boolean }>("assistant_desktop_opencode_status"))
      .then(setStatus).catch(() => setStatus(null));
  }, [client.local, selected]);
  const label = !client.local ? undefined : !selected ? "Install" : selected.ownership === "managed" ? "Update" : undefined;
  async function run() {
    setBusy(true);
    setError("");
    try {
      await invoke("assistant_desktop_managed_opencode_update");
      const next = selected ? await client.readSnapshot()
        : await client.mutate({ selectInstallation: { runtime: "opencode", selection: { ownership: "managed" } } });
      if (next) onSnapshot(next);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  }
  return <SettingsSection title="Coding tool">
    <SettingsRow title="OpenCode" description={status?.installed
      ? `OpenCode ${status.version ?? ""}${status.acpReady ? " · ready for the Builder profile" : " · install Avatar's version to use it with the Builder profile"}`
      : "Optional. The Builder profile uses it for coding work when it is installed."}
      control={label ? <Button size="sm" variant="outline" disabled={busy || !client.online || !runtime?.canManageRuntimes} onClick={() => void run()}>
        {busy ? "Working…" : label}
      </Button> : undefined} />
    {error ? <StatusText role="alert" tone="error">{error}</StatusText> : null}
  </SettingsSection>;
}
