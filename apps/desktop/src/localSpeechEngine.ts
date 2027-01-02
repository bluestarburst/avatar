import {
  appendLocalSpeechPartial,
  beginLocalSpeechPartial,
  cancelLocalSpeechPartial,
  getSpeechModelStatus,
  installSpeechModel,
  transcribeLocalSamples,
  type NativeSpeechModelStatus,
} from "./tauriBridge.js";

const MAX_CAPTURE_SECONDS = 30;
const PARTIAL_INTERVAL_MS = 750;
const PARTIAL_STEP_SECONDS = 0.25;

export interface LocalSpeechState {
  phase: "idle" | "preparing" | "recording" | "transcribing" | "error";
  message: string;
  model?: NativeSpeechModelStatus;
}

export class LocalSpeechEngine {
  private stream?: MediaStream;
  private context?: AudioContext;
  private source?: MediaStreamAudioSourceNode;
  private processor?: ScriptProcessorNode;
  private silentGain?: GainNode;
  private chunks: Float32Array[] = [];
  private sampleRate = 0;
  private startedAt = 0;
  private partialTimer?: ReturnType<typeof setTimeout>;
  private partialEnabled = false;
  private partialOffset = 0;
  private partialGeneration = 0;
  private partialWork: Promise<void> = Promise.resolve();

  /** Live text while recording; the composer splits stable and tentative words. */
  onPartial?: (text: string) => void;

  async prepare(): Promise<NativeSpeechModelStatus> {
    let status = await getSpeechModelStatus();
    if (!status) {
      throw new Error("Local speech is available only in the native desktop app.");
    }
    if (!status.ready) {
      status = await installSpeechModel();
    }
    if (!status?.ready) {
      throw new Error(status?.message ?? "Local speech model setup did not complete.");
    }
    return status;
  }

  async start(): Promise<void> {
    if (this.stream) throw new Error("Microphone capture is already active.");
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error("This platform does not expose microphone capture.");
    }
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
      video: false,
    });
    try {
      const context = new AudioContext();
      const source = context.createMediaStreamSource(stream);
      const processor = context.createScriptProcessor(4_096, 1, 1);
      const silentGain = context.createGain();
      silentGain.gain.value = 0;
      this.chunks = [];
      this.sampleRate = context.sampleRate;
      this.startedAt = Date.now();
      processor.onaudioprocess = (event) => {
        if (Date.now() - this.startedAt >= MAX_CAPTURE_SECONDS * 1_000) {
          void this.stopCapture();
          return;
        }
        this.chunks.push(new Float32Array(event.inputBuffer.getChannelData(0)));
      };
      source.connect(processor);
      processor.connect(silentGain);
      silentGain.connect(context.destination);
      this.stream = stream;
      this.context = context;
      this.source = source;
      this.processor = processor;
      this.silentGain = silentGain;
      this.partialGeneration += 1;
      this.partialOffset = 0;
      this.partialWork = Promise.resolve();
      this.partialEnabled = false;
      try {
        await beginLocalSpeechPartial();
        this.partialEnabled = true;
        this.schedulePartial(this.partialGeneration);
      } catch {
        this.partialEnabled = false;
      }
    } catch (error) {
      for (const track of stream.getTracks()) track.stop();
      throw error;
    }
  }

  async stopAndTranscribe(): Promise<string> {
    if (!this.stream || !this.context) {
      throw new Error("Microphone capture is not active.");
    }
    const sampleRate = this.sampleRate;
    const chunks = this.chunks;
    await this.stopPartial();
    await this.stopCapture();
    const length = chunks.reduce((total, chunk) => total + chunk.length, 0);
    const samples = new Array<number>(length);
    let offset = 0;
    for (const chunk of chunks) {
      for (let index = 0; index < chunk.length; index += 1) {
        samples[offset + index] = chunk[index] ?? 0;
      }
      offset += chunk.length;
    }
    const result = await transcribeLocalSamples(sampleRate, samples);
    if (!result?.text.trim()) throw new Error("No speech was detected.");
    return result.text.trim();
  }

  async cancel(): Promise<void> {
    await this.stopPartial();
    await this.stopCapture();
    this.chunks = [];
  }

  get recording(): boolean {
    return Boolean(this.stream);
  }

  private schedulePartial(generation: number): void {
    if (generation !== this.partialGeneration || !this.partialEnabled) return;
    this.partialTimer = setTimeout(() => { void this.pollPartial(generation); }, PARTIAL_INTERVAL_MS);
  }

  private async pollPartial(generation: number): Promise<void> {
    if (!this.stream || generation !== this.partialGeneration || !this.partialEnabled) return;
    const total = this.chunks.reduce((length, chunk) => length + chunk.length, 0);
    if (total - this.partialOffset >= Math.max(1, Math.round(this.sampleRate * PARTIAL_STEP_SECONDS))) {
      const fresh: number[] = [];
      let cursor = 0;
      for (const chunk of this.chunks) {
        const end = cursor + chunk.length;
        if (end > this.partialOffset) {
          const start = Math.max(0, this.partialOffset - cursor);
          for (let index = start; index < chunk.length; index += 1) fresh.push(chunk[index] ?? 0);
        }
        cursor = end;
      }
      this.partialOffset = total;
      this.partialWork = (async () => {
        try {
          const result = await appendLocalSpeechPartial(this.sampleRate, fresh);
          if (generation === this.partialGeneration && this.stream && result?.text.trim()) {
            this.onPartial?.(result.text.trim());
          }
        } catch {
          // Partial text is best effort; the final transcript still runs at stop.
        }
      })();
      await this.partialWork;
    }
    this.schedulePartial(generation);
  }

  private async stopPartial(): Promise<void> {
    this.partialGeneration += 1;
    this.partialEnabled = false;
    if (this.partialTimer !== undefined) {
      clearTimeout(this.partialTimer);
      this.partialTimer = undefined;
    }
    await this.partialWork.catch(() => undefined);
    await cancelLocalSpeechPartial().catch(() => undefined);
  }

  private async stopCapture(): Promise<void> {
    this.processor?.disconnect();
    this.source?.disconnect();
    this.silentGain?.disconnect();
    for (const track of this.stream?.getTracks() ?? []) track.stop();
    await this.context?.close().catch(() => undefined);
    this.stream = undefined;
    this.context = undefined;
    this.source = undefined;
    this.processor = undefined;
    this.silentGain = undefined;
  }
}
