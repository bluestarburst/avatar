import { useSyncExternalStore } from "react";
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
  return <SettingsSection aria-label="Appearance">
    <SettingsRow title="Theme"
      control={<SelectControl label="Theme" value={preference} options={[
        { id: "system", label: "System" },
        { id: "light", label: "Light" },
        { id: "dark", label: "Dark" },
      ]} onChange={value => {
        if (value === "system" || value === "light" || value === "dark") setAppearancePreference(value);
      }} />} />
    <ToggleField
      label="Show reply details"
      description="Speed, computer and model for each reply."
      selected={chatDiagnostics}
      onChange={setChatDiagnosticsPreference}
    />
  </SettingsSection>;
}
