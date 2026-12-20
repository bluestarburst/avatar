import { addPluginListener, invoke } from "@tauri-apps/api/core";
import { isNativeShell } from "./nativeShell.js";

export interface CallAudioSource {
  start(callId: string, audio: (pcm: string) => void, state: (value: { active: boolean; muted: boolean; speaker: boolean; error?: string }) => void): Promise<void>;
  stop(): Promise<void>;
  mute(enabled: boolean): Promise<void>;
  speaker(enabled: boolean): Promise<void>;
}

export function createCallAudio(): CallAudioSource {
  return isNativeShell() ? new IosCallAudio() : new BrowserCallAudio();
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

/** Browser input mechanism only. No VAD, transcripts or conversation loop. */
class BrowserCallAudio implements CallAudioSource {
  private stream?: MediaStream;
  private context?: AudioContext;
  private processor?: AudioWorkletNode;
  private ended = false;
  private notify?: Parameters<CallAudioSource["start"]>[2];
  private muted = false;
  private speakerOn = true;
  async start(_id: string, audio: (pcm: string) => void, state: Parameters<CallAudioSource["start"]>[2]) {
    this.ended = false;
    this.notify = state;
    const context = new AudioContext({ sampleRate: 16000 });
    this.context = context;
    await context.resume();
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true }, video: false });
    if (this.ended) { stream.getTracks().forEach(track => track.stop()); return; }
    this.stream = stream;
    await context.audioWorklet.addModule(new URL("./callPcmWorklet.js", import.meta.url).href);
    if (this.ended) return;
    const processor = new AudioWorkletNode(context, "assistant-call-pcm");
    this.processor = processor;
    processor.port.onmessage = event => {
      if (this.ended) return;
      const bytes = new Uint8Array(event.data as ArrayBuffer);
      audio(btoa(String.fromCharCode(...bytes)));
    };
    const silent = context.createGain(); silent.gain.value = 0;
    context.createMediaStreamSource(stream).connect(processor).connect(silent).connect(context.destination);
  }
  async stop() {
    this.ended = true;
    this.processor?.disconnect(); this.processor = undefined;
    this.stream?.getTracks().forEach(track => track.stop()); this.stream = undefined;
    const context = this.context; this.context = undefined;
    if (context && context.state !== "closed") await context.close();
  }
  async mute(enabled: boolean) {
    this.muted = enabled;
    this.stream?.getAudioTracks().forEach(track => { track.enabled = !enabled; });
    this.notify?.({ active: true, muted: this.muted, speaker: this.speakerOn });
  }
  async speaker(enabled: boolean) { this.speakerOn = enabled; }
}
