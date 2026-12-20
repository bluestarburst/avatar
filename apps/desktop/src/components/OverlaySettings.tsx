import { useEffect, useState } from "react";
import {
  Button,
  SelectControl,
  SettingsFooter,
  SettingsGroup,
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
  { id: "avatar-place-auto", label: "Snap to windows" },
  { id: "avatar-place-dock", label: "Sit above Dock or taskbar" },
  { id: "avatar-place-bottom", label: "Sit at display bottom" },
  { id: "avatar-place-free", label: "Free placement" },
] as const;

type PlacementId = (typeof placementOptions)[number]["id"];

const nudgeActions = [
  ["avatar-left", "Left"],
  ["avatar-right", "Right"],
  ["avatar-up", "Up"],
  ["avatar-down", "Down"],
] as const;

/**
 * Desktop avatar overlay controls: opt-in overlay, internal VRM storage, tray placement mirrors, and TTS auto-response.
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
    return <SettingsSection title="Desktop overlay" description="Avatar window placement, model, and speech on this computer.">
      <StatusText role="status" tone={message ? "error" : "muted"}>{message || "Loading overlay settings…"}</StatusText>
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

  const overlayDescription = status.overlaySupported
    ? "Off by default. When on, the desktop avatar window and tray controls are available on this computer."
    : "The desktop avatar overlay is not available on this platform yet.";

  const vrmDescription = status.customModelInstalled
    ? "Your VRM is stored inside Assistant. Missing or invalid files fall back to the bundled default model."
    : "Upload a self-contained VRM up to 32 MiB. It is copied into app storage on this computer.";

  return <SettingsSection title="Desktop overlay" description="Avatar window placement, model, and speech on this computer." aria-busy={busy}>
    <SettingsGroup>
      <ToggleField
        label="Enable desktop overlay"
        selected={status.enabled}
        disabled={busy || !status.overlaySupported}
        description={overlayDescription}
        onChange={enabled => void run(() => updateOverlaySettings({ enabled }), setStatus)}
      />
      <ToggleField
        label="Use custom VRM"
        selected={status.vrmEnabled}
        disabled={busy || !status.enabled}
        description={vrmDescription}
        onChange={vrmEnabled => void run(() => updateOverlaySettings({ vrmEnabled }), setStatus)}
      />
      <SettingsRow
        title="VRM model"
        description={status.modelId ? `Stored model id: ${status.modelId}` : "No custom model uploaded yet."}
        control={<Button type="button" size="sm" variant="outline" disabled={busy || !status.enabled}
          onClick={() => void run(() => chooseOverlayVrm(), setStatus)}>Upload VRM…</Button>}
      />
      <SettingsRow
        title="Placement"
        description="Matches the tray Position menu while the overlay is active."
        control={<SelectControl
          label="Overlay placement"
          value={placement}
          disabled={busy || !status.enabled || !status.overlaySupported}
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
        title="Fine position"
        description="Nudge the avatar in 20 px steps."
        control={<div className="flex flex-wrap gap-2">
          {nudgeActions.map(([id, label]) => (
            <Button key={id} type="button" size="sm" variant="outline" disabled={busy || !status.enabled}
              onClick={() => void run(() => overlaySettingsAction(id))}>{label}</Button>
          ))}
        </div>}
      />
      <ToggleField
        label="TTS auto-response"
        selected={status.ttsAutoResponse}
        disabled={busy || !status.enabled}
        description="Speak assistant replies automatically when local voice is available."
        onChange={ttsAutoResponse => void run(() => updateOverlaySettings({ ttsAutoResponse }), setStatus)}
      />
    </SettingsGroup>
    {message ? <SettingsFooter status={<StatusText role="status">{message}</StatusText>} /> : null}
  </SettingsSection>;
}