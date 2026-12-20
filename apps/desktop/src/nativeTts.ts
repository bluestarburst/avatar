import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { NativeTtsPlayback, NativeTtsModelId } from "@assistant/core/browser";
import type { MessageSpeechVoiceStatus } from "@assistant/core/conversation";
/** Pocket TTS's own built-in voice: needs no reference clip. OmniVoice always needs one. */
export const BUILTIN_VOICE = { selectionId: "builtin-voice-v1", name: "Built-in voice" } as const;

export async function renderHostMessageSpeech(requestId: string, text: string, speed: number, model: NativeTtsModelId,
  signal: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
  if (signal.aborted) throw new DOMException("Speech request cancelled.", "AbortError");
  const work = invoke<ArrayBuffer>("assistant_desktop_tts_render", { requestId, text, speed, model });
  const abort = () => { void invoke("assistant_desktop_tts_cancel_render", { requestId }).catch(() => undefined); };
  signal.addEventListener("abort", abort, { once: true });
  try {
    const raw = await work;
    if (signal.aborted) throw new DOMException("Speech request cancelled.", "AbortError");
    const bytes = new Uint8Array(raw);
    if (bytes.byteLength > 8 * 1024 * 1024) throw new Error("Host speech audio exceeds its size limit.");
    return bytes;
  } finally { signal.removeEventListener("abort", abort); }
}

export interface SpeechPreferences { autoResponse: boolean }
export interface VoiceSetup { installed: boolean; stage: string; state: string; message: string; voiceName?: string; referenceText?: string; defaultVoice?: boolean; model?: NativeTtsModelId }
export interface VoiceReferenceChoice { selectionId: string; name: string }
export const readVoiceSetup = (model: NativeTtsModelId = "pocket"): Promise<VoiceSetup> => invoke("assistant_desktop_tts_setup_status", { model });
export const chooseVoiceReference = (): Promise<VoiceReferenceChoice | null> => invoke("assistant_desktop_tts_choose_reference");
export async function warmInstalledVoice(playback: NativeTtsPlayback, preferred: NativeTtsModelId, active: () => boolean) {
  if (!isTauri()) return;
  const fallback = preferred === "omnivoice" ? "pocket" : "omnivoice";
  for (const model of [preferred, fallback] as const) {
    if (!active()) return;
    const setup = await readVoiceSetup(model);
    if (setup.installed && active()) {
      await playback.prepare(model);
      return;
    }
  }
}

const voiceInstalls = new Map<NativeTtsModelId, Promise<VoiceSetup>>();
const voiceInstallFailures = new Map<NativeTtsModelId, string>();
/** One install per model, whether this desktop or a paired device started it. */
export function installLocalVoice(selectionId: string, transcript: string, model: NativeTtsModelId = "pocket"): Promise<VoiceSetup> {
  const running = voiceInstalls.get(model);
  if (running) return running;
  voiceInstallFailures.delete(model);
  const work = invoke<VoiceSetup>("assistant_desktop_tts_install", { selectionId, transcript, model })
    .catch((error: unknown) => {
      voiceInstallFailures.set(model, String(error).slice(0, 512));
      throw error;
    })
    .finally(() => { if (voiceInstalls.get(model) === work) voiceInstalls.delete(model); });
  voiceInstalls.set(model, work);
  return work;
}

/** A paired device may ask the host to download its built-in voice; setup progress stays host-owned. */
export async function ensureHostVoice(model: NativeTtsModelId, install: boolean): Promise<MessageSpeechVoiceStatus> {
  if (!isTauri()) throw new Error("Local voice requires the desktop speech runtime.");
  const setup = await readVoiceSetup(model);
  if (!setup.installed && install && !voiceInstalls.has(model)) {
    void installLocalVoice(BUILTIN_VOICE.selectionId, "", model).catch(() => undefined);
  }
  const installing = !setup.installed && voiceInstalls.has(model);
  const failure = !setup.installed && !installing ? voiceInstallFailures.get(model) : undefined;
  return {
    installed: setup.installed,
    installing,
    // installation.json can say "running" after an interrupted install; only this process's tracker is current.
    state: (setup.installed ? "complete" : installing ? "running" : failure ? "error" : "idle").slice(0, 32),
    stage: (setup.stage ?? "").slice(0, 64),
    message: (failure ?? (installing ? setup.message : setup.installed ? "Voice is ready on your host." : "This voice is not set up on your host yet.")).slice(0, 512),
    voiceName: (setup.voiceName || BUILTIN_VOICE.name).slice(0, 128),
  };
}
export const subscribeVoiceSetup = (listener: (setup: VoiceSetup) => void) =>
  listen<VoiceSetup>("assistant-voice-setup", event => listener(event.payload));
export const readSpeechPreferences = (): Promise<SpeechPreferences> => invoke("assistant_desktop_tts_preferences");
export const setSpeechAutoResponse = (enabled: boolean): Promise<SpeechPreferences> =>
  invoke("assistant_desktop_tts_preferences", { enabled });
export const subscribeSpeechPreferences = (listener: (preferences: SpeechPreferences) => void) =>
  listen<SpeechPreferences>("assistant-tts-preferences", event => listener(event.payload));

/** Uses native playback so a hidden host WebView needs no browser audio gesture. */
export function nativeTtsPlayback(): NativeTtsPlayback {
  const preparations = new Map<NativeTtsModelId, { work: Promise<void>; readyAt?: number }>();
  return {
    prepare(model = "pocket") {
      if (!isTauri()) return Promise.reject(new Error("Local voice requires the desktop speech runtime."));
      let preparation = preparations.get(model);
      // Refresh before the provider's one-hour idle eviction.
      if (preparation?.readyAt && Date.now() - preparation.readyAt > 55 * 60_000) preparation = undefined;
      if (!preparation) {
        preparations.clear();
        const entry: { work: Promise<void>; readyAt?: number } = { work: Promise.resolve() };
        entry.work = invoke<void>("assistant_desktop_tts_prepare", { model }).catch(error => {
          preparations.delete(model);
          throw new Error(String(error));
        }).then(() => { entry.readyAt = Date.now(); });
        preparations.set(model, entry);
        preparation = entry;
      }
      return preparation.work;
    },
    async play(text, speed, signal, onPlaying, automatic = false, model = "pocket") {
      const requestId = crypto.randomUUID();
      const stop = await listen<string>("assistant-tts-playing", event => {
        if (event.payload === requestId && !signal.aborted) onPlaying();
      });
      try {
        if (signal.aborted) throw new DOMException("Speech cancelled.", "AbortError");
        await this.prepare(model);
        if (signal.aborted) throw new DOMException("Speech cancelled.", "AbortError");
        await invoke("assistant_desktop_tts_play", { text, speed, requestId, automatic, model });
      } catch (error) {
        if (signal.aborted) throw new DOMException("Speech cancelled.", "AbortError");
        throw new Error(String(error));
      } finally {
        stop();
      }
    },
    async stop() { if (isTauri()) await invoke("assistant_desktop_tts_stop"); },
  };
}
