import { invoke } from "@tauri-apps/api/core";
import { emitDeviceDebugEvent } from "./deviceDebug.js";

type WebAudioSession = { type: string };
type PlaybackSession = { configured?: boolean; category?: string; mode?: string; outputs?: string[] };

/**
 * Must run synchronously in the playback gesture, before an AudioContext
 * starts. WebKit gives Web Audio an ambient session that the Ring/Silent
 * switch mutes, and push-to-talk leaves the native session in `.record`.
 * A live call owns a play-and-record session, so it is left alone.
 */
export function preparePlaybackOutput(callActive: boolean): Promise<void> {
  const session = (navigator as Navigator & { audioSession?: WebAudioSession }).audioSession;
  const type = callActive ? "auto" : "playback";
  try { if (session && session.type !== type) session.type = type; } catch { /* Older WebKit has no writable audio session. */ }
  if (callActive || !("__TAURI_INTERNALS__" in window)) return Promise.resolve();
  return invoke<PlaybackSession>("plugin:local-audio|prepare_playback").then(state => {
    emitDeviceDebugEvent("conversation-trace", {
      traceKind: "speech-output-prepared", audioSessionConfigured: String(state.configured ?? false),
      audioCategory: state.category, audioMode: state.mode, audioOutputs: state.outputs?.join(":"),
      webAudioSession: session?.type ?? "unsupported",
    });
  }, () => {
    emitDeviceDebugEvent("conversation-trace", {
      traceKind: "speech-output-prepared", audioSessionConfigured: "false", errorCode: "native-audio-session",
      webAudioSession: session?.type ?? "unsupported",
    });
  });
}

export async function checkPocketResources(): Promise<void> {
  if (!("__TAURI_INTERNALS__" in window)) return;
  const memory = await invoke<{ physicalBytes?: number | null; availableBytes?: number | null }>("assistant_mobile_tts_resources");
  // Rust serializes unavailable measurements as null; unknown is not zero.
  if ((memory.physicalBytes != null && memory.physicalBytes < 4 * 1024 ** 3)
      || (memory.availableBytes != null && memory.availableBytes < 768 * 1024 ** 2)) {
    throw new Error("This device does not have enough free memory for Pocket TTS right now. Close other apps or choose Host speech.");
  }
}

function database(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("assistant-client-voice", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("reference");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(new Error("Your reference voice could not be stored on this device."));
  });
}
export async function clientVoiceReference(): Promise<File | undefined> {
  const db = await database();
  try {
    return await new Promise((resolve, reject) => {
      const request = db.transaction("reference").objectStore("reference").get("pocket");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  } finally { db.close(); }
}
export async function saveClientVoiceReference(reference?: File): Promise<void> {
  if (reference && reference.size > 10 * 1024 ** 2) throw new Error("Choose a reference audio file smaller than 10 MB.");
  const db = await database();
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction("reference", "readwrite");
      const store = transaction.objectStore("reference");
      if (reference) store.put(reference, "pocket"); else store.delete("pocket");
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(new Error("Your reference voice could not be saved."));
      transaction.onabort = transaction.onerror;
    });
  } finally { db.close(); }
}
