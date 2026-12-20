import { invoke } from "@tauri-apps/api/core";
import type { AssistantOpenRtcRuntimeAuthPayload } from "@assistant/core/auth";

export type MobileE2eRuntimeConfig = {
  deviceId: string;
  displayName: string;
  role: "primary" | "secondary";
  phase: "initial" | "catchup";
  runConversationProbe: boolean;
  openRtcAuth: AssistantOpenRtcRuntimeAuthPayload;
};

export async function loadMobileE2eRuntimeConfig():
Promise<MobileE2eRuntimeConfig | undefined> {
  if (import.meta.env.VITE_ASSISTANT_E2E !== "1") return undefined;
  const config = await invoke<MobileE2eRuntimeConfig | null>(
    "assistant_mobile_e2e_runtime_config",
  );
  return config ?? undefined;
}

/**
 * Debug-only wiring override for the on-device model. The native command
 * returns true only in a debug simulator build launched with the
 * `assistant-tiny-model-wiring` argument; release builds compile it to false.
 * Outcomes under it carry `qualification: "wiring-test-only"` and never count
 * as device qualification.
 */
export async function loadTinyModelWiringOverride(): Promise<boolean> {
  if (!("__TAURI_INTERNALS__" in globalThis)) return false;
  try {
    return (await invoke<boolean>("assistant_mobile_tiny_model_wiring")) === true;
  } catch {
    return false;
  }
}
