import { useSyncExternalStore } from "react";
import {
  getAppearancePreference,
  getChatDiagnosticsPreference,
  setAppearancePreference,
  setChatDiagnosticsPreference,
  subscribeAppearance,
  subscribeChatDiagnostics,
} from "../appearance.js";
import { SelectControl, SettingsRow, SettingsSection, ToggleField } from "../design/index.js";

export function AppearanceSettings() {
  const preference = useSyncExternalStore(subscribeAppearance, getAppearancePreference);
  const chatDiagnostics = useSyncExternalStore(subscribeChatDiagnostics, getChatDiagnosticsPreference);
  return <SettingsSection title="Appearance" aria-label="Appearance">
    <SettingsRow title="Color scheme" description="Choose how Avatar looks on this device."
      control={<SelectControl label="Theme" value={preference} options={[
        { id: "system", label: "System", description: "Follow your device’s appearance" },
        { id: "light", label: "Light" },
        { id: "dark", label: "Dark" },
      ]} onChange={value => {
        if (value === "system" || value === "light" || value === "dark") setAppearancePreference(value);
      }} />} />
    <ToggleField
      label="Chat diagnostics"
      description="Show tokens/sec, host computer, and engine/model in chat and profile views."
      selected={chatDiagnostics}
      onChange={setChatDiagnosticsPreference}
    />
  </SettingsSection>;
}
