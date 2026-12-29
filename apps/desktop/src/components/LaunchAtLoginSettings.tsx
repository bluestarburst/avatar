import { useEffect, useState } from "react";
import { SettingsSection, StatusText, ToggleField } from "../design/index.js";
import { launchAtLogin, type NativeLaunchAtLogin } from "../tauriBridge.js";

/** Start Avatar when you sign in, so Hermes and its scheduled jobs keep running. */
export function LaunchAtLoginSettings() {
  const [state, setState] = useState<NativeLaunchAtLogin | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  useEffect(() => {
    let alive = true;
    void (launchAtLogin() ?? Promise.resolve(null)).then(value => { if (alive) setState(value); }).catch(() => undefined);
    return () => { alive = false; };
  }, []);
  if (!state?.supported) return null;
  const change = (enabled: boolean) => {
    setBusy(true);
    setMessage("");
    void (launchAtLogin(enabled) ?? Promise.resolve(null))
      .then(value => { if (value) setState(value); })
      .catch(error => setMessage(error instanceof Error ? error.message : String(error)))
      .finally(() => setBusy(false));
  };
  return <SettingsSection title="Startup">
    <ToggleField label="Open at login" selected={state.enabled} disabled={busy} onChange={change}
      description="Scheduled tasks only run while Avatar is open." />
    {message ? <StatusText>{message}</StatusText> : null}
  </SettingsSection>;
}
