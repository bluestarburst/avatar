import { addPluginListener, invoke } from "@tauri-apps/api/core";
import { BrowserCallAudio, type CallAudioSource } from "@assistant/core/browser";
import callPcmWorklet from "../../../packages/core/src/speech/callPcmWorklet.js?url&no-inline";
import { isNativeShell } from "./nativeShell.js";

export function createCallAudio(): CallAudioSource {
  return isNativeShell() ? new IosCallAudio() : new BrowserCallAudio(callPcmWorklet);
}

class IosCallAudio implements CallAudioSource {
  private id?: string;
  private generation = 0;
  private listeners: Array<{ unregister(): Promise<void> }> = [];
  async start(id: string, audio: (pcm: string) => void, state: Parameters<CallAudioSource["start"]>[2]) {
    const generation = ++this.generation;
    if (await invoke("assistant_mobile_platform") !== "ios") throw new Error("Native calling is currently available on iOS.");
    if (generation !== this.generation) return;
    this.id = id;
    this.listeners.push(await addPluginListener<{ callId: string; pcm: string }>("local-audio", "callAudio", event => {
      if (this.id === event.callId) audio(event.pcm);
    }));
    this.listeners.push(await addPluginListener<{ callId: string; active: boolean; muted: boolean; speaker: boolean; error?: string }>("local-audio", "callState", event => {
      if (this.id === event.callId) state(event);
    }));
    if (generation !== this.generation) { await this.stop(); return; }
    await this.control("start");
  }
  private async control(action: string, enabled?: boolean) {
    if (this.id) await invoke("plugin:local-audio|call_control", { request: { callId: this.id, action, enabled: enabled ?? null } });
  }
  async stop() {
    this.generation++;
    try { await this.control("end"); }
    finally { this.id = undefined; await Promise.allSettled(this.listeners.splice(0).map(listener => listener.unregister())); }
  }
  mute(enabled: boolean) { return this.control("mute", enabled); }
  speaker(enabled: boolean) { return this.control("speaker", enabled); }
}
