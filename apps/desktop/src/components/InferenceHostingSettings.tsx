import { useCallback, useEffect, useState } from "react";
import { ToggleField, SettingsRow, SettingsSection, StatusText } from "../design/index.js";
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
  return <SettingsSection title="Enrolled inference hosting"
    description="Let other Avatar devices on your account call this computer's shared models through assistant.inference.v1. Cloud provider keys never leave this host.">
    <SettingsRow title="Host shared models for enrolled devices"
      description={developerApiEnabled
        ? "Uses the same shared-model list as Settings → Developer API."
        : "Turn on Developer API and share at least one model before enabling remote hosting."}
      control={<ToggleField label="Host shared models for enrolled devices" selected={selected}
        disabled={!client.online || busy || !client.local || !developerApiEnabled}
        onChange={value => void save(value)} />} />
    {message ? <StatusText role="alert" tone="error">{message}</StatusText> : null}
  </SettingsSection>;
}