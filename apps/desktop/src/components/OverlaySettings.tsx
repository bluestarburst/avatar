import { useEffect, useState } from "react";
import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp } from "lucide-react";
import {
  Button,
  SelectControl,
  SettingsFooter,
  SettingsRow,
  SettingsSection,
  StatusText,
  ToggleField,
} from "../design/index.js";
import {
  chooseOverlayVrm,
  overlaySettingsAction,
  readOverlaySettings,
  subscribeOverlaySettings,
  updateOverlaySettings,
  type OverlaySettingsStatus,
} from "../overlaySettings.js";

const messageOf = (error: unknown) =>
  error instanceof Error ? error.message : typeof error === "string" ? error : "Overlay settings could not change.";

const placementOptions = [
  { id: "avatar-place-auto", label: "On top of windows" },
  { id: "avatar-place-dock", label: "Above the taskbar or Dock" },
  { id: "avatar-place-bottom", label: "Bottom of the screen" },
  { id: "avatar-place-free", label: "Anywhere" },
] as const;

type PlacementId = (typeof placementOptions)[number]["id"];

const nudgeActions = [
  ["avatar-left", "Left", ArrowLeft],
  ["avatar-right", "Right", ArrowRight],
  ["avatar-up", "Up", ArrowUp],
  ["avatar-down", "Down", ArrowDown],
] as const;

/**
 * Desktop avatar overlay controls, shown while the character is on: internal VRM storage, tray placement mirrors, and TTS auto-response.
 */
export function OverlaySettings() {
  const [status, setStatus] = useState<OverlaySettingsStatus | null>(null);
  const [placement, setPlacement] = useState<PlacementId>("avatar-place-auto");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");

  useEffect(() => {
    let active = true;
    const refresh = () => {
      void readOverlaySettings()
        .then(value => { if (active) setStatus(value); })
        .catch(error => { if (active) setMessage(messageOf(error)); });
    };
    refresh();
    const stopPreferences = subscribeOverlaySettings(refresh);
    return () => {
      active = false;
      void stopPreferences.then(unsubscribe => unsubscribe());
    };
  }, []);

  // Say what is happening instead of leaving the page blank while the status loads or fails.
  if (!status) {
    return <SettingsSection title="Look and position">
      <StatusText role="status" tone={message ? "error" : "muted"}>{message || "Loading…"}</StatusText>
    </SettingsSection>;
  }

  async function run<T>(work: () => Promise<T>, onSuccess?: (value: T) => void) {
    setBusy(true);
    setMessage("");
    try {
      const value = await work();
      onSuccess?.(value);
    } catch (error) {
      setMessage(messageOf(error));
    } finally {
      setBusy(false);
    }
  }

  return <SettingsSection title="Look and position" aria-busy={busy}>
      <SettingsRow
        title="Character"
        description="A VRM file, up to 32 MB"
        control={<Button type="button" size="sm" variant="outline" disabled={busy}
          onClick={() => void run(() => chooseOverlayVrm(), setStatus)}>{status.customModelInstalled ? "Replace…" : "Choose file…"}</Button>}
      />
      {status.customModelInstalled || status.vrmEnabled ? <ToggleField
        label="Use my character"
        selected={status.vrmEnabled}
        disabled={busy}
        onChange={vrmEnabled => void run(() => updateOverlaySettings({ vrmEnabled }), setStatus)}
      /> : null}
      <SettingsRow
        title="Position"
        control={<SelectControl
          label="Position"
          value={placement}
          disabled={busy || !status.overlaySupported}
          options={placementOptions.map(option => ({ id: option.id, label: option.label }))}
          onChange={value => {
            if (!placementOptions.some(option => option.id === value)) return;
            const id = value as PlacementId;
            setPlacement(id);
            void run(() => overlaySettingsAction(id));
          }}
        />}
      />
      <SettingsRow
        title="Nudge"
        control={<div className="flex flex-wrap gap-2">
          {nudgeActions.map(([id, label, Icon]) => (
            <Button key={id} type="button" size="icon-sm" variant="outline" aria-label={label} title={label} disabled={busy}
              onClick={() => void run(() => overlaySettingsAction(id))}><Icon aria-hidden="true" /></Button>
          ))}
        </div>}
      />
      <ToggleField
        label="Read replies aloud"
        selected={status.ttsAutoResponse}
        disabled={busy}
        onChange={ttsAutoResponse => void run(() => updateOverlaySettings({ ttsAutoResponse }), setStatus)}
      />
    {message ? <SettingsFooter status={<StatusText role="status">{message}</StatusText>} /> : null}
  </SettingsSection>;
}