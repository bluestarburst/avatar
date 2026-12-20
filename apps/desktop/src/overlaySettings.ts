import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

export interface OverlaySettingsStatus {
  enabled: boolean;
  overlaySupported: boolean;
  vrmEnabled: boolean;
  customModelInstalled: boolean;
  modelId: string | null;
  ttsAutoResponse: boolean;
}

export const readOverlaySettings = () => invoke<OverlaySettingsStatus>("assistant_desktop_overlay_settings");

export const updateOverlaySettings = (patch: {
  enabled?: boolean;
  vrmEnabled?: boolean;
  ttsAutoResponse?: boolean;
}) => invoke<OverlaySettingsStatus>("assistant_desktop_overlay_settings", patch);

export const chooseOverlayVrm = () => invoke<OverlaySettingsStatus>("assistant_desktop_overlay_choose_vrm");

export const overlaySettingsAction = (id: string) => invoke<void>("assistant_desktop_overlay_action", { id });

export const subscribeOverlaySettings = (listener: () => void) =>
  listen("assistant-overlay-preferences", () => listener());