import { invoke } from "@tauri-apps/api/core";
import type { AssistantOpenRtcRuntimeAuthPayload } from "@assistant/core/auth";

export function isE2eEnabled(): boolean {
  return import.meta.env.VITE_ASSISTANT_E2E === "1";
}

export function emitE2eEvent(kind: string, detail: Record<string, unknown> = {}): void {
  if (!isE2eEnabled()) {
    return;
  }
  const event = JSON.stringify({
    kind,
    ts: new Date().toISOString(),
    ...detail,
  });
  void invoke("assistant_desktop_e2e_event", { event }).catch(() => undefined);
}

export async function loadDesktopE2eRuntimeConfig(): Promise<{
  openRtcAuth: AssistantOpenRtcRuntimeAuthPayload;
} | undefined> {
  if (!isE2eEnabled()) return undefined;
  const config = await invoke<{
      openRtcAuth: AssistantOpenRtcRuntimeAuthPayload;
  } | null>(
    "assistant_desktop_e2e_runtime_config",
  );
  return config ?? undefined;
}
