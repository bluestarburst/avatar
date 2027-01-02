import { invoke } from "@tauri-apps/api/core";
import { isNativeShell } from "./nativeShell.js";

const MAX_CAPTURE_SECONDS = 30;
const PARTIAL_INTERVAL_MS = 750;

export interface MobileSpeechModelStatus {
  modelId: string;
  installed: boolean;
  ready: boolean;
  archiveBytes: number;
  sha256: string;
  license: string;
  language: string;
  message: string;
}

interface NativeTranscript {
  text: string;
  sampleRate: number;
  sampleCount: number;
}

export class MobileLocalSpeechEngine {
  private active = false;
  private partialTimer?: ReturnType<typeof setTimeout>;
  private partialGeneration = 0;

  /** Live text while recording; the composer splits stable and tentative words. */
  onPartial?: (text: string) => void;

  async prepare(): Promise<MobileSpeechModelStatus> {
    requireNative();
    let status = await invoke<MobileSpeechModelStatus>("assistant_mobile_speech_status");
    if (!status.ready) {
      const estimate = await navigator.storage?.estimate?.();
      const available = estimate?.quota !== undefined
        ? estimate.quota - (estimate.usage ?? 0)
        : undefined;
      if (available !== undefined && available < status.archiveBytes * 2.5) {
        throw new Error("Not enough local storage is available for the speech model.");
      }
      status = await invoke<MobileSpeechModelStatus>("assistant_mobile_speech_install");
    }
    if (!status.ready) throw new Error(status.message);
    return status;
  }

  async start(): Promise<void> {
    requireNative();
    if (this.active) throw new Error("Microphone capture is already active.");
    await this.prepare();
    await invoke("plugin:local-audio|start_capture", {
      request: { maxSeconds: MAX_CAPTURE_SECONDS },
    });
    this.active = true;
    this.partialGeneration += 1;
    this.schedulePartial(this.partialGeneration);
  }

  async stopAndTranscribe(): Promise<string> {
    if (!this.active) throw new Error("Microphone capture is not active.");
    this.stopPartial();
    let result: NativeTranscript;
    try {
      result = await invoke<NativeTranscript>("assistant_mobile_speech_transcribe");
    } finally {
      this.active = false;
    }
    if (result.sampleCount < result.sampleRate * 0.18) throw new Error("No speech was detected.");
    const text = result.text.trim();
    if (!text) throw new Error("No speech was detected.");
    return text;
  }

  async cancel(): Promise<void> {
    this.stopPartial();
    await invoke("assistant_mobile_speech_cancel_install").catch(() => undefined);
    if (this.active) {
      this.active = false;
      await invoke("plugin:local-audio|cancel_capture").catch(() => undefined);
    }
  }

  get recording(): boolean {
    return this.active;
  }

  private schedulePartial(generation: number): void {
    if (!this.active || generation !== this.partialGeneration) return;
    this.partialTimer = setTimeout(() => { void this.pollPartial(generation); }, PARTIAL_INTERVAL_MS);
  }

  private async pollPartial(generation: number): Promise<void> {
    if (!this.active || generation !== this.partialGeneration) return;
    try {
      const result = await invoke<NativeTranscript>("assistant_mobile_speech_partial");
      if (generation === this.partialGeneration && this.active && result?.text.trim()) {
        this.onPartial?.(result.text.trim());
      }
    } catch {
      // Partial text is best effort; the final transcript still runs at stop.
    }
    this.schedulePartial(generation);
  }

  private stopPartial(): void {
    this.partialGeneration += 1;
    if (this.partialTimer !== undefined) {
      clearTimeout(this.partialTimer);
      this.partialTimer = undefined;
    }
  }
}

function requireNative(): void {
  if (!isNativeShell()) {
    throw new Error("Local speech is available in the native mobile app.");
  }
}
