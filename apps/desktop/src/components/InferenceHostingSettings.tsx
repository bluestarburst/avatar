import { useCallback, useEffect, useState } from "react";
import { ToggleField, SettingsSection, StatusText } from "../design/index.js";
import { getDeveloperApiStatus } from "../tauriBridge.js";
import type { DeviceRuntimeClient } from "../settings/deviceRuntimeClient.js";

export function InferenceHostingSettings({ client, enabled }: {
  client: DeviceRuntimeClient;
  enabled: boolean;
}) {
  const [developerApiEnabled, setDeveloperApiEnabled] = useState(false);
  useEffect(() => {
    if (!client.local) return;
    void Promise.resolve(getDeveloperApiStatus()).then(status => {
      setDeveloperApiEnabled(Boolean(status?.snapshot?.settings.enabled && status.snapshot.settings.models.length > 0));
    }).catch(() => setDeveloperApiEnabled(false));
  }, [client.local, enabled]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [selected, setSelected] = useState(enabled);
  useEffect(() => setSelected(enabled), [enabled]);
  const save = useCallback(async (value: boolean) => {
    setBusy(true);
    setMessage("");
    try {
      setSelected(value);
      await client.mutate({ inferenceHostingEnabled: value });
    } catch (error) {
      setSelected(enabled);
      setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }, [client, enabled]);
  return <SettingsSection title="Sharing">
    <ToggleField label="Share models with my devices" selected={selected}
      description={developerApiEnabled ? "Cloud provider keys stay on this computer." : "First turn on the external API and share a model in Developer."}
      disabled={!client.online || busy || !client.local || !developerApiEnabled}
      onChange={value => void save(value)} />
    {message ? <StatusText role="alert" tone="error">{message}</StatusText> : null}
  </SettingsSection>;
}