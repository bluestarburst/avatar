import { listen } from "@tauri-apps/api/event";
import type { SpeechCue } from "@assistant/core/browser";
import type { CallLevelSource } from "@assistant/ui";
import type { NativeHermesGatewayEvent } from "./tauriBridge.js";

/** Avatar's voice in the page that plays it. Other windows are sent the same cues. */
const heard = new Set<(level: number) => void>();
const loudness = (cue: SpeechCue) => "level" in cue ? Math.sqrt(cue.level) : "stop" in cue ? 0 : undefined;

export function reportCallSpeech(cue: SpeechCue): void {
  const level = loudness(cue);
  if (level !== undefined) heard.forEach(listener => listener(level));
}

/** Both sides of a call made at this computer: its microphone as Hermes hears it, and the reply. */
export const subscribeVoiceLevel: CallLevelSource = listener => {
  let stopped = false;
  const unlisten: Array<() => void> = [];
  const output = (level: number) => listener(level, "output");
  heard.add(output);
  const follow = <T,>(name: string, receive: (payload: T) => void) => void Promise.resolve()
    .then(() => listen<T>(name, ({ payload }) => { if (!stopped) receive(payload); }))
    .then(stop => { if (stopped) stop(); else unlisten.push(stop); })
    .catch(() => undefined); // Without the native shell there is nothing to meter.
  follow<NativeHermesGatewayEvent>("assistant://hermes-gateway-event", payload => {
    const level = payload.type === "voice.level" ? payload.payload?.level : undefined;
    if (typeof level === "number") listener(level, "input");
  });
  follow<SpeechCue>("assistant-avatar-speech", cue => {
    const level = loudness(cue);
    if (level !== undefined) output(level);
  });
  return () => { stopped = true; heard.delete(output); unlisten.forEach(stop => stop()); };
};
