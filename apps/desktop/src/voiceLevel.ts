import { listen } from "@tauri-apps/api/event";
import type { NativeHermesGatewayEvent } from "./tauriBridge.js";

/** The microphone level (0 to 1) while this computer's Hermes records. */
export function subscribeVoiceLevel(listener: (level: number) => void): () => void {
  let stopped = false;
  let unlisten: (() => void) | undefined;
  void Promise.resolve()
    .then(() => listen<NativeHermesGatewayEvent>("assistant://hermes-gateway-event", ({ payload }) => {
      const level = payload.type === "voice.level" ? payload.payload?.level : undefined;
      if (!stopped && typeof level === "number") listener(level);
    }))
    .then(stop => { if (stopped) stop(); else unlisten = stop; })
    .catch(() => undefined); // Without the native shell there is no microphone to meter.
  return () => { stopped = true; unlisten?.(); };
}
