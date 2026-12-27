import { addPluginListener, invoke } from "@tauri-apps/api/core";
import { BrowserCallAudio, type CallAudioSource } from "@assistant/core/browser";
import callPcmWorklet from "../../../packages/core/src/speech/callPcmWorklet.js?url&no-inline";
import { isNativeShell } from "./nativeShell.js";

const lockKeepsCallKey = "assistant.calls.lock-keeps-call";

/** On unless turned off: the side button locks the phone and the call goes on. Off uses the iPhone call screen. */
export function readLockKeepsCall(): boolean {
  try { return globalThis.localStorage?.getItem(lockKeepsCallKey) !== "0"; } catch { return true; }
}

export function writeLockKeepsCall(enabled: boolean): void {
  try { globalThis.localStorage?.setItem(lockKeepsCallKey, enabled ? "1" : "0"); } catch { /* Best effort, like other preferences. */ }
}

type Route = () => Promise<{ peerId: string; avenueId: string }>;

export function createCallAudio(route?: Route): CallAudioSource {
  return isNativeShell() ? new IosCallAudio(route) : new BrowserCallAudio(callPcmWorklet);
}

class IosCallAudio implements CallAudioSource {
  readonly nativeAudio = true;
  onLevel?: CallAudioSource["onLevel"];
  constructor(private readonly route?: Route) {}
  refresh() { return this.control("refresh"); }
  private id?: string;
  private generation = 0;
  private listeners: Array<{ unregister(): Promise<void> }> = [];
  async start(id: string, _audio: (pcm: string) => void, state: Parameters<CallAudioSource["start"]>[2]) {
    const generation = ++this.generation;
    if (await invoke("assistant_mobile_platform") !== "ios") throw new Error("Native calling is currently available on iOS.");
    if (generation !== this.generation) return;
    this.id = id;
    this.listeners.push(await addPluginListener<{ callId: string; active: boolean; muted: boolean; speaker: boolean; error?: string }>("local-audio", "callState", event => {
      if (this.id === event.callId) state(event);
    }));
    this.listeners.push(await addPluginListener<{ callId: string; input: number; output: number }>("local-audio", "callLevel", event => {
      if (this.id !== event.callId) return;
      this.onLevel?.(event.input, "input");
      this.onLevel?.(event.output, "output");
    }));
    if (generation !== this.generation) { await this.stop(); return; }
    if (!this.route) throw new Error("Connect to the voice host.");
    const route = await this.route();
    if (generation !== this.generation) return;
    await invoke("assistant_mobile_voice_stream", { callId: id, ...route, callScreen: !readLockKeepsCall() });
    if (generation !== this.generation) {
      await invoke("plugin:local-audio|call_control", { request: { callId: id, action: "end", enabled: null } });
    }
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
