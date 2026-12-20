import { invoke } from "@tauri-apps/api/core";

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
  void invoke("assistant_mobile_e2e_event", { event }).catch(() => undefined);
}
