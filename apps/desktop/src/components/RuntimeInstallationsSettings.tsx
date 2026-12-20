import { useState } from "react";
import { Package } from "lucide-react";
import { Button, Disclosure, SelectControl, SettingsFooter, SettingsRow, ToggleField } from "../design/index.js";
import { EmbeddableSection } from "../settings/EmbeddableSection.js";
import type { DeviceRuntimeInstallation, DeviceRuntimeSnapshot } from "@assistant/core/browser";
import type { DeviceRuntimeClient, DeviceRuntimesMutateInput } from "../settings/deviceRuntimeClient.js";

type Selection = DeviceRuntimeInstallation["candidates"][number];
const key = (selection: Selection) => selection.ownership === "managed" ? "managed" : selection.executable;

export function RuntimeInstallationsSettings({ client, snapshot, onSnapshot, refresh }: {
  client: DeviceRuntimeClient;
  snapshot: DeviceRuntimeSnapshot | null;
  onSnapshot(snapshot: DeviceRuntimeSnapshot): void;
  refresh(): Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [updating, setUpdating] = useState(false);
  const [message, setMessage] = useState("");
  const installations = snapshot?.installations ?? [];
  const background = snapshot?.backgroundService;
  const disabled = busy || !client.online || !snapshot?.canManageRuntimes;
  async function run(operation: () => Promise<void>) {
    setBusy(true);
    setMessage("");
    try { await operation(); }
    catch (error) { setMessage(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  }
  const change = (patch: DeviceRuntimesMutateInput) => run(async () => {
    try { onSnapshot(await client.mutate(patch)); }
    catch (error) {
      await refresh().catch(() => undefined);
      throw error;
    }
    if (patch.selectInstallation) setMessage("Installation verified. Your histories, models, and settings were kept.");
  });
  const changeBackground = (enabled: boolean) => change({ backgroundServiceEnabled: enabled });
  const managed = installations.some(item => item.selected?.ownership === "managed");
  const updateManaged = () => run(async () => {
    setUpdating(true);
    try {
      const result = await client.updateManaged();
      setMessage(result.message);
      if (result.snapshot) onSnapshot(result.snapshot);
    } finally { setUpdating(false); }
  });
  return <EmbeddableSection title="Installations & background service" icon={Package} description="Use an existing installation or a copy managed by Avatar.">
    {installations.map(item => {
      const label = item.runtime === "ollama" ? "Ollama installation"
        : item.runtime === "opencode" ? "OpenCode installation" : "Hermes installation";
      return <SettingsRow key={item.runtime} title={label}
        description={item.selected?.ownership === "existing" ? "Updates and uninstall stay under your control." : "Installing another copy won't change your selection."}
        status={<Disclosure title="Data location"><p className="break-all">{item.dataHome}</p></Disclosure>}
        control={<SelectControl label={label}
          value={item.selected ? key(item.selected) : ""} disabled={disabled || item.candidates.length === 0}
          options={item.candidates.map(selection => ({ id: key(selection), label: selection.ownership === "managed" ? "Managed by Avatar" : "Existing installation", description: selection.ownership === "existing" ? selection.executable : "Avatar handles qualified updates and recovery." }))}
          onChange={value => { const selected = item.candidates.find(candidate => key(candidate) === value); if (selected) void change({ selectInstallation: { runtime: item.runtime, selection: selected } }); }} />} />;
    })}
    {background?.supported ? <ToggleField label="Background service" selected={background.enabled} disabled={disabled}
      onChange={enabled => void changeBackground(enabled)}
      description="Keep the managed Hermes host available after closing Avatar. Turning this off stops that service; it does not delete your data." /> : null}
    <SettingsFooter status={<>
      {background?.supported ? <span role="status" className="block">{busy ? "Updating runtime settings…" : background.running ? background.enabled ? background.ready ? "Background service is running." : "Background service needs attention. Turn it off or retry setup." : "Background service is still running. Retry Stop before closing Avatar." : "Background service is stopped."}</span> : null}
      {message ? <span role="status" className="block whitespace-pre-line text-foreground">{message}</span> : null}
    </>}>
      {background?.supported && !background.enabled && background.running ? <Button variant="outline" disabled={disabled} onClick={() => void changeBackground(false)}>Retry Stop</Button> : null}
      <Button variant="outline" disabled={busy || !client.online} onClick={() => void run(refresh)}>Check for installations</Button>
      {managed ? <Button variant="outline" disabled={disabled} onClick={() => void updateManaged()}>
        {updating ? "Updating managed runtimes…" : "Update managed runtimes"}
      </Button> : null}
    </SettingsFooter>
  </EmbeddableSection>;
}
