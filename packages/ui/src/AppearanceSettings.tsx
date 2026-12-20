import { useSyncExternalStore } from "react";
import { Palette } from "lucide-react";
import { SelectControl } from "./select.js";
import { SettingsRow, SettingsSection, ToggleField } from "./settings.js";
import {
  getAppearancePreference,
  getChatDiagnosticsPreference,
  setAppearancePreference,
  setChatDiagnosticsPreference,
  subscribeAppearance,
  subscribeChatDiagnostics,
} from "./appearance.js";

export function AppearanceSettings() {
  const preference = useSyncExternalStore(subscribeAppearance, getAppearancePreference);
  const chatDiagnostics = useSyncExternalStore(subscribeChatDiagnostics, getChatDiagnosticsPreference);
  return <SettingsSection title="Appearance" icon={Palette}>
    <SettingsRow title="Theme" description="Choose how Avatar looks on this device."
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
