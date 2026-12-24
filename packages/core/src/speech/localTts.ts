import { fadeOutTail, splitPocketSpeechText } from "./pocketSpeechChunks.js";

export const KITTEN_TTS_MODEL = {
  id: "KittenML/kitten-tts-nano-0.8-int8",
  revision: "84781d74e29ee25217551556398b42f80593a813",
  license: "Apache-2.0",
  sampleRate: 24_000,
  downloadBytes: 27_648_873,
  voices: ["Bella", "Jasper", "Luna", "Bruno", "Rosie", "Hugo", "Kiki", "Leo"],
} as const;

export type KittenVoice = typeof KITTEN_TTS_MODEL.voices[number];
export const KOKORO_TTS_MODEL = {
  id: "hexgrad/Kokoro-82M",
  runtimeId: "onnx-community/Kokoro-82M-v1.0-ONNX",
  revision: "1939ad2a8e416c0acfeecc08a694d14ef25f2231",
  license: "Apache-2.0",
  parameters: 82_000_000,
  downloadBytes: 92_883_356,
  modelSha256: "fbae9257e1e05ffc727e951ef9b9c98418e6d79f1c9b6b13bd59f5c9028a1478",
  voiceSha256: "d583ccff3cdca2f7fae535cb998ac07e9fcb90f09737b9a41fa2734ec44a8f0b",
  defaultVoice: "af_heart",
} as const;
export const OMNIVOICE_TTS_MODEL = {
  id: "k2-fsa/OmniVoice",
  revision: "c5fdb5ccb189668d56333f77ba2629f4cd7535f4",
  license: "Apache-2.0",
} as const;
export type NativeTtsModelId = "omnivoice" | "pocket";
export type TtsModelId = NativeTtsModelId | "kitten" | "kokoro";

/** Desktop supplies the local Hermes command provider and native audio player. */
/** A worker that accepts a render but never answers must not hold the reply queue. */
const RENDER_TIMEOUT_MS = 30_000;
/** Host speech that never arrives is abandoned. Long text renders for longer, so the budget scales with it. */
const RECEIVE_TIMEOUT_MS = 30_000;
const RECEIVE_MS_PER_CHAR = 60;
/** A reply under someone's voice: still audible, but easy to talk over. */
const DUCKED_GAIN = 0.2;
const FLOOR_RAMP_SECONDS = 0.08;
/** Conversational speech, for a clause whose length is not known yet. */
const SPOKEN_CHARS_PER_SECOND = 15;

/** Lip-sync cue for an avatar: live loudness (0..1), a precomputed envelope at
 * `rate` frames per second (native playback), or a stop. */
export type SpeechCue = { level: number } | { envelope: number[]; rate: number } | { stop: true };

export interface NativeTtsPlayback {
  prepare(model?: NativeTtsModelId): Promise<void>;
  play(text: string, speed: number, signal: AbortSignal, onPlaying: () => void, automatic?: boolean, model?: NativeTtsModelId): Promise<void>;
  stop(): Promise<void>;
}

export interface LocalTtsState {
  phase: "idle" | "downloading" | "loading" | "ready" | "generating" | "playing" | "error";
  message: string;
  currentBytes?: number;
  totalBytes?: number;
}

type WorkerMessage = {
  type: "ready" | "status" | "progress" | "audio" | "error";
  requestId?: string;
  phase?: LocalTtsState["phase"];
  message?: string;
  currentBytes?: number;
  totalBytes?: number;
  audio?: ArrayBuffer;
  sampleRate?: number;
};

export class LocalTtsEngine {
  private remotePlayback?: AbortController;
  private nativePlayback?: AbortController;
  constructor(private readonly native?: NativeTtsPlayback,
    private readonly clientOptions?: {
      checkPocketResources?: () => Promise<void>;
      /**
       * Runs synchronously inside the playback gesture, before an AudioContext
       * is created or resumed. iOS uses it to select a playback audio session;
       * Web Audio is otherwise silenced by the Ring/Silent switch.
       */
      prepareOutput?: () => void | Promise<void>;
    }) {}

  private prepareOutput(): Promise<void> {
    try {
      // Output setup is best effort: a failed hint must not block audible playback.
      return Promise.resolve(this.clientOptions?.prepareOutput?.()).catch(() => undefined);
    } catch { return Promise.resolve(); }
  }
  private pocketReference?: Blob;

  /** Reference audio stays on the playback device; it is never sent to a host. */
  async setPocketReference(reference?: Blob): Promise<void> {
    await this.stop();
    this.pocketReference = reference;
    this.worker?.terminate();
    this.worker = undefined;
    this.readyModels.clear();
  }

  private async pocketReferenceSamples(): Promise<Float32Array> {
    await this.clientOptions?.checkPocketResources?.();
    const memory = (navigator as Navigator & { deviceMemory?: number }).deviceMemory;
    if (memory !== undefined && memory < 4) throw new Error("Pocket TTS needs at least 4 GB of device memory. Choose Host speech on this device.");
    const storage = await navigator.storage?.estimate?.();
    if (storage?.quota !== undefined && storage.quota - (storage.usage ?? 0) < 450_000_000) {
      throw new Error("Pocket TTS needs about 450 MB of free storage for installation. Free some space or choose Host speech.");
    }
    if (!this.pocketReference) throw new Error("Pocket TTS on this device speaks with a reference clip. Import one, or choose Kokoro or Host speech.");
    const bytes = await this.pocketReference.arrayBuffer();
    const context = new AudioContext();
    try {
      const decoded = await context.decodeAudioData(bytes);
      if (decoded.duration < 1) throw new Error("Choose a voice reference with at least one second of speech.");
      // Only ten seconds of mono PCM reach the encoder, at its native rate.
      const length = Math.floor(Math.min(10, decoded.duration) * 24_000);
      const samples = new Float32Array(length);
      for (let channel = 0; channel < decoded.numberOfChannels; channel++) {
        const input = decoded.getChannelData(channel);
        for (let i = 0; i < length; i++) samples[i] += (input[Math.min(input.length - 1, Math.floor(i * decoded.sampleRate / 24_000))] ?? 0) / decoded.numberOfChannels;
      }
      return samples;
    } finally { await context.close(); }
  }
  /** Receives lip-sync cues (speech loudness) while this engine plays audio. */
  onSpeech?: (cue: SpeechCue) => void;
  private speechTaps = new WeakMap<BaseAudioContext, AudioNode>();
  private floor: "play" | "duck" | "pause" = "play";
  private readonly floorGains = new WeakMap<BaseAudioContext, GainNode>();
  private suspending?: ReturnType<typeof setTimeout>;
  /** Clips of the current playback, on their context's clock. */
  private heardClips: { at: number; seconds: number }[] = [];
  private heardAll = false;

  /** Quiet or hold the current reply while someone may be talking over it. Later clauses keep the setting. */
  setFloor(floor: "play" | "duck" | "pause"): void {
    if (floor === this.floor) return;
    this.floor = floor;
    if (this.audioContext) this.applyFloor(this.audioContext);
  }

  private applyFloor(context: AudioContext): void {
    clearTimeout(this.suspending);
    const gain = this.floorGains.get(context)?.gain;
    const level = this.floor === "play" ? 1 : this.floor === "duck" ? DUCKED_GAIN : 0;
    if (gain) {
      const now = context.currentTime;
      gain.cancelScheduledValues(now);
      gain.setValueAtTime(gain.value, now);
      gain.linearRampToValueAtTime(level, now + FLOOR_RAMP_SECONDS);
    }
    if (this.floor !== "pause") {
      if (context.state === "suspended") void context.resume().catch(() => undefined);
      return;
    }
    // Stopping the clock holds every scheduled clip, so the reply resumes on the same word.
    this.suspending = setTimeout(() => {
      if (this.floor === "pause" && context.state === "running") void context.suspend().catch(() => undefined);
    }, gain ? FLOOR_RAMP_SECONDS * 1000 : 0);
  }

  /** Held or not, how much of the current clause has been played (0..1). `chars` estimates one still arriving. */
  heardFraction(chars: number): number {
    const context = this.audioContext;
    if (!context || !this.heardClips.length) return 0;
    const now = context.currentTime - (context.outputLatency || context.baseLatency || 0);
    let played = 0, total = 0;
    for (const clip of this.heardClips) {
      total += clip.seconds;
      played += Math.min(clip.seconds, Math.max(0, now - clip.at));
    }
    if (!this.heardAll) total = Math.max(total, chars / SPOKEN_CHARS_PER_SECOND);
    return total > 0 ? Math.min(1, played / total) : 0;
  }

  private beginPlayback(context: AudioContext): void {
    this.audioContext = context;
    this.heardClips = [];
    this.heardAll = false;
    if (this.floor !== "play") this.speechOutput(context);
    if (this.floor !== "play" || this.floorGains.has(context)) this.applyFloor(context);
  }
  /** Speech routes through one analyser per context; its loudness drives avatar lip sync. */
  private speechOutput(context: BaseAudioContext): AudioNode {
    const existing = this.speechTaps.get(context);
    if (existing) return existing;
    // Without a lip-sync listener (or analyser support) speech goes straight out.
    let output: AudioNode = context.destination;
    if (typeof context.createGain === "function") {
      const gain = context.createGain();
      gain.connect(output);
      this.floorGains.set(context, gain);
      output = gain;
    }
    if (!this.onSpeech || typeof context.createAnalyser !== "function") {
      this.speechTaps.set(context, output);
      return output;
    }
    const analyser = context.createAnalyser();
    analyser.fftSize = 1024;
    analyser.connect(output);
    this.speechTaps.set(context, analyser);
    const data = new Float32Array(analyser.fftSize);
    let last = 0, ticks = 0;
    const timer = setInterval(() => {
      if (context.state === "closed") { clearInterval(timer); if (last > 0) this.onSpeech?.({ level: 0 }); return; }
      if (!this.onSpeech) return;
      analyser.getFloatTimeDomainData(data);
      let sum = 0;
      for (const sample of data) sum += sample * sample;
      const level = Math.round(Math.min(1, Math.sqrt(sum / data.length) / 0.12) * 100) / 100;
      if (Math.abs(level - last) >= 0.03 || (level === 0 && last !== 0) || (level > 0 && ++ticks >= 5)) { ticks = 0; last = level; this.onSpeech({ level }); }
    }, 33);
    return analyser;
  }
  private worker?: Worker;
  private audioContext?: AudioContext;
  private activatedContext?: AudioContext;

  /** Called synchronously from Send's user gesture, before async LLM/model work. */
  activate(): void {
    if (this.native) return;
    try {
      void this.prepareOutput();
      this.activatedContext ??= new AudioContext();
      if (this.activatedContext.state === "suspended") void this.activatedContext.resume().catch(error => {
        this.setState({ phase: "error", message: error instanceof Error ? error.message : "Tap play to allow audio." });
      });
    } catch { /* Unsupported audio still fails visibly at playback. */ }
  }

  private releaseContext(context?: AudioContext): Promise<void> {
    return context && context !== this.activatedContext ? context.close().catch(() => undefined) : Promise.resolve();
  }
  private source?: AudioBufferSourceNode;
  private streamSources: AudioBufferSourceNode[] = [];
  private playbackGeneration = 0;
  private state: LocalTtsState = { phase: "idle", message: "Ready to install local speech playback." };
  private listeners = new Set<(state: LocalTtsState) => void>();
  private pendingPrepare?: Promise<void>;
  private rejectPrepare?: (error: Error) => void;
  private pendingPrepareModel?: TtsModelId;
  private readyModels = new Set<TtsModelId>();
  private workerModel?: TtsModelId;
  private pendingRequest?: {
    requestId: string;
    resolve: (audio: { samples: Float32Array; sampleRate: number }) => void;
    reject: (error: Error) => void;
  };
  private pendingChunks = new Map<string, {
    resolve: (audio: { samples: Float32Array; sampleRate: number }) => void;
    reject: (error: Error) => void;
  }>();

  subscribe(listener: (state: LocalTtsState) => void): () => void {
    this.listeners.add(listener);
    listener(this.snapshot);
    return () => this.listeners.delete(listener);
  }

  get snapshot(): LocalTtsState {
    return { ...this.state };
  }

  async prepare(model: TtsModelId = "pocket"): Promise<void> {
    if (model === "omnivoice" || (model === "pocket" && this.native)) {
      if (!this.native) throw new Error(`${model === "pocket" ? "Pocket TTS" : "OmniVoice"} requires the local desktop speech runtime.`);
      this.setState({ phase: "loading", message: "Preparing the voice locally…" });
      try {
        await this.native.prepare(model);
        this.setState({ phase: "ready", message: `${model === "pocket" ? "Pocket TTS" : "OmniVoice"} is ready on this device.` });
      } catch (error) {
        this.setState({ phase: "error", message: error instanceof Error ? error.message : "OmniVoice setup failed." });
        throw error;
      }
      return;
    }
    if (this.workerModel && this.workerModel !== model && (model === "pocket" || this.workerModel === "pocket")) {
      this.worker?.terminate(); this.worker = undefined; this.readyModels.clear(); this.workerModel = undefined;
    }
    if (this.readyModels.has(model)) return;
    if (this.pendingPrepare && this.pendingPrepareModel === model) return this.pendingPrepare;
    if (this.pendingPrepare) await this.pendingPrepare;
    const generation = this.playbackGeneration;
    this.pendingPrepareModel = model;
    this.setState({ phase: "loading", message: model === "pocket" ? "Checking this device for Pocket TTS…" : "Preparing local speech…" });
    this.pendingPrepare = (async () => {
      const reference = model === "pocket" ? await this.pocketReferenceSamples() : undefined;
      this.assertCurrentPlayback(generation);
      const worker = this.ensureWorker();
      await new Promise<void>((resolve, reject) => {
        this.rejectPrepare = reject;
        const onMessage = (event: MessageEvent<WorkerMessage>) => {
          if (event.data.type === "ready") {
            worker.removeEventListener("message", onMessage);
            this.readyModels.add(model); this.workerModel = model;
            this.setState({ phase: "ready", message: model === "pocket"
              ? "Pocket TTS is ready on this device." : model === "kitten"
              ? "KittenTTS Nano is ready on this device." : "Kokoro-82M is ready on this device." });
            resolve();
          } else if (event.data.type === "error" && !event.data.requestId) {
            worker.removeEventListener("message", onMessage);
            reject(new Error(event.data.message ?? "Local TTS setup failed."));
          }
        };
        worker.addEventListener("message", onMessage);
        worker.postMessage({ type: "prepare", model, reference: reference?.buffer }, reference ? [reference.buffer] : []);
      });
    })().catch(error => {
      if (!(error instanceof DOMException && error.name === "AbortError"))
        this.setState({ phase: "error", message: error instanceof Error ? error.message : "Local TTS setup failed." });
      throw error;
    }).finally(() => {
      this.rejectPrepare = undefined;
      this.pendingPrepare = undefined;
      this.pendingPrepareModel = undefined;
    });
    return this.pendingPrepare;
  }

  async play(
    text: string,
    voice: KittenVoice = "Jasper",
    speed = 1,
    model: TtsModelId = "omnivoice",
    automatic = false,
  ): Promise<void> {
    const normalized = text.trim();
    if (!normalized) throw new Error("Message text is required for speech.");
    if (normalized.length > 20_000) throw new Error("Message is too long for local speech playback.");
    if (!Number.isFinite(speed) || speed < 0.5 || speed > 2) {
      throw new Error("Speech speed must be between 0.5 and 2.");
    }

    if (model === "omnivoice" || (model === "pocket" && this.native)) {
      if (!this.native) throw new Error(`${model === "pocket" ? "Pocket TTS" : "OmniVoice"} requires the local desktop speech runtime.`);
      await this.stop();
      const controller = new AbortController();
      this.nativePlayback = controller;
      this.setState({ phase: "generating", message: "Generating speech locally…" });
      try {
        await this.native.play(normalized, speed, controller.signal, () => {
          if (!controller.signal.aborted) this.setState({ phase: "playing", message: "Speaking." });
        }, automatic, model);
        if (controller.signal.aborted) throw new DOMException("Speech playback cancelled.", "AbortError");
        if (!controller.signal.aborted) this.setState({ phase: "ready", message: `${model === "pocket" ? "Pocket TTS" : "OmniVoice"} is ready on this device.` });
      } catch (error) {
        if (controller.signal.aborted) throw new DOMException("Speech playback cancelled.", "AbortError");
        this.setState({ phase: "error", message: error instanceof Error ? error.message : "OmniVoice playback failed." });
        throw error;
      } finally {
        if (this.nativePlayback === controller) this.nativePlayback = undefined;
      }
      return;
    }

    // Safari and WKWebView require Web Audio to be unlocked while the click's
    // transient user activation is still live. Model preparation and inference
    // can take seconds, so create and resume the context before the first await.
    const output = this.prepareOutput();
    const context = this.activatedContext ?? new AudioContext();
    const unlock = unlockOutput(context, output);

    await this.stop();
    const playbackGeneration = ++this.playbackGeneration;
    try {
      await unlock;
      this.assertCurrentPlayback(playbackGeneration);
      if (context.state === "suspended") {
        throw new Error("Local speech playback is blocked. Tap play again to allow audio.");
      }
      this.beginPlayback(context);

      await this.prepare(model);
      this.assertCurrentPlayback(playbackGeneration);
      if (model === "pocket") {
        const chunks = splitPocketSpeechText(normalized);
        let nextChunk: Promise<{ samples: Float32Array; sampleRate: number }> | undefined =
          this.generatePocketChunkInWorker(chunks[0]!, voice, speed);
        for (let index = 0; index < chunks.length; index += 1) {
          this.assertCurrentPlayback(playbackGeneration);
          this.setState({
            phase: "generating",
            message: chunks.length > 1
              ? `Generating speech ${index + 1} of ${chunks.length}…`
              : "Generating speech locally…",
          });
          const samplesPromise = nextChunk;
          if (!samplesPromise) break;
          nextChunk = index + 1 < chunks.length
            ? this.generatePocketChunkInWorker(chunks[index + 1]!, voice, speed)
            : undefined;
          const { samples, sampleRate } = await samplesPromise;
          this.assertCurrentPlayback(playbackGeneration);
          validateGeneratedSpeech(samples, sampleRate);
          if (index < chunks.length - 1) fadeOutTail(samples, sampleRate);
          this.setState({ phase: "playing", message: "Playing speech generated on this device." });
          await this.playSamples(context, samples, sampleRate, speed, model);
        }
        if (this.audioContext === context) {
          this.audioContext = undefined;
          await this.releaseContext(context);
          this.setState({ phase: "ready", message: "Pocket TTS is ready on this device." });
        }
      } else {
        const requestId = crypto.randomUUID();
        this.setState({ phase: "generating", message: "Generating speech locally…" });
        const generated = new Promise<{ samples: Float32Array; sampleRate: number }>((resolve, reject) => {
          this.pendingRequest = { requestId, resolve, reject };
        });
        const deadline = setTimeout(() => this.abandonGeneration(requestId), RENDER_TIMEOUT_MS);
        this.ensureWorker().postMessage({
          type: "generate",
          requestId,
          model,
          text: normalized,
          voice,
          speed,
        });
        let audio: { samples: Float32Array; sampleRate: number };
        try {
          audio = await generated;
        } finally {
          clearTimeout(deadline);
        }
        const { samples, sampleRate } = audio;
        this.assertCurrentPlayback(playbackGeneration);
        validateGeneratedSpeech(samples, sampleRate);
        this.setState({ phase: "playing", message: "Playing speech generated on this device." });
        await this.playSamples(context, samples, sampleRate, speed, model);
        if (this.audioContext === context) {
          this.audioContext = undefined;
          await this.releaseContext(context);
          this.setState({
            phase: "ready",
            message: model === "kitten"
              ? "KittenTTS Nano is ready on this device."
              : "Kokoro-82M is ready on this device.",
          });
        }
      }
    } catch (error) {
      if (this.audioContext === context) this.audioContext = undefined;
      await this.releaseContext(context);
      if (!(error instanceof DOMException && error.name === "AbortError")) {
        const message = error instanceof Error ? error.message : "Local speech playback failed.";
        this.setState({ phase: "error", message });
      }
      throw error;
    }
  }

  /** Unlock audio during the tap, then receive verified host audio without a local model. */
  async playReceived(load: (signal: AbortSignal) => Promise<Uint8Array<ArrayBuffer>>, spokenChars = 0): Promise<void> {
    const output = this.prepareOutput();
    const context = this.activatedContext ?? new AudioContext();
    const unlock = unlockOutput(context, output);
    const stopped = this.stop();
    const generation = this.playbackGeneration;
    const controller = new AbortController();
    try {
      await stopped;
      this.assertCurrentPlayback(generation);
      this.remotePlayback = controller;
      await unlock;
      this.assertCurrentPlayback(generation);
      if (context.state === "suspended") throw new Error("Tap play again to allow audio.");
      this.beginPlayback(context);
      this.setState({ phase: "generating", message: "Preparing speech on your host…" });
      const bytes = await this.untilReceived(load(controller.signal), controller,
        Math.max(RECEIVE_TIMEOUT_MS, spokenChars * RECEIVE_MS_PER_CHAR));
      this.assertCurrentPlayback(generation);
      if (bytes.byteLength < 44 || bytes.byteLength > 8 * 1024 * 1024) throw new Error("Invalid host speech audio.");
      const buffer = await context.decodeAudioData(bytes.slice().buffer);
      this.assertCurrentPlayback(generation);
      if (!Number.isFinite(buffer.duration) || buffer.duration <= 0 || buffer.duration > 180) throw new Error("Invalid host speech duration.");
      const source = context.createBufferSource();
      source.buffer = buffer; source.connect(this.speechOutput(context)); this.source = source;
      this.setState({ phase: "playing", message: "Playing speech from your host on this device." });
      this.heardClips = [{ at: context.currentTime, seconds: buffer.duration }];
      this.heardAll = true;
      await playToEnd(source, buffer.duration, controller.signal, () => this.floor === "pause");
      this.assertCurrentPlayback(generation);
      this.source = undefined; this.audioContext = undefined;
      this.setState({ phase: "ready", message: "Host speech finished." });
    } catch (error) {
      if (generation === this.playbackGeneration && !(error instanceof DOMException && error.name === "AbortError")) {
        this.setState({ phase: "error", message: error instanceof Error ? error.message : String(error) });
      }
      throw error;
    } finally {
      if (this.remotePlayback === controller) this.remotePlayback = undefined;
      if (this.audioContext === context) this.audioContext = undefined;
      await this.releaseContext(context);
    }
  }

  /**
   * Play in-call PCM as it arrives. The first audible chunk enters `playing`
   * before `feed` resolves. A WAV is played only when no PCM was scheduled.
   */
  async playStreamed(feed: (signal: AbortSignal, player: {
    append(pcm: Uint8Array): void;
    finish(): void;
    wav(bytes: Uint8Array): Promise<void>;
  }) => Promise<void>): Promise<void> {
    const output = this.prepareOutput();
    const context = this.activatedContext ?? new AudioContext();
    const unlock = unlockOutput(context, output);
    const stopped = this.stop();
    const generation = this.playbackGeneration;
    const controller = new AbortController();
    let heardPcm = false;
    let finished = false;
    const playhead = { time: 0 };
    const sources: AudioBufferSourceNode[] = [];
    try {
      await stopped;
      this.assertCurrentPlayback(generation);
      this.remotePlayback = controller;
      await unlock;
      this.assertCurrentPlayback(generation);
      if (context.state === "suspended") throw new Error("Tap play again to allow audio.");
      this.beginPlayback(context);
      this.setState({ phase: "generating", message: "Preparing speech on your host…" });
      const markPlaying = () => {
        if (this.state.phase === "playing") return;
        this.setState({ phase: "playing", message: "Playing speech from your host on this device." });
      };
      await feed(controller.signal, {
        append: (pcm) => {
          this.assertCurrentPlayback(generation);
          if (controller.signal.aborted || finished) throw new DOMException("Speech cancelled.", "AbortError");
          const samples = pcmSamples(pcm);
          this.schedulePcm(context, samples, playhead, sources);
          heardPcm = true;
          if (samples.some(sample => Math.abs(sample) > 64)) markPlaying();
        },
        finish: () => {
          finished = this.heardAll = true;
          if (!heardPcm) throw new Error("Host ended the speech stream without audio.");
          if (this.state.phase !== "playing") markPlaying();
        },
        wav: async (bytes) => {
          if (heardPcm) throw new Error("Speech arrived twice.");
          finished = true;
          this.assertCurrentPlayback(generation);
          if (bytes.byteLength < 44 || bytes.byteLength > 8 * 1024 * 1024) throw new Error("Invalid host speech audio.");
          const buffer = await context.decodeAudioData(bytes.slice().buffer);
          this.assertCurrentPlayback(generation);
          if (!Number.isFinite(buffer.duration) || buffer.duration <= 0 || buffer.duration > 180) throw new Error("Invalid host speech duration.");
          const source = context.createBufferSource();
          source.buffer = buffer;
          source.connect(this.speechOutput(context));
          this.source = source;
          sources.push(source);
          this.heardClips = [{ at: context.currentTime, seconds: buffer.duration }];
          this.heardAll = true;
          markPlaying();
          await playToEnd(source, buffer.duration, controller.signal, () => this.floor === "pause");
        },
      });
      this.assertCurrentPlayback(generation);
      if (!finished) throw new Error("Host ended the speech stream without audio.");
      if (heardPcm) await this.waitForPlayhead(context, playhead.time, sources, controller.signal);
      this.assertCurrentPlayback(generation);
      this.streamSources = this.streamSources.filter(source => !sources.includes(source));
      if (this.audioContext === context) this.audioContext = undefined;
      this.setState({ phase: "ready", message: "Host speech finished." });
    } catch (error) {
      for (const source of sources) { try { source.stop(); } catch { /* Already stopped. */ } }
      if (generation === this.playbackGeneration && !(error instanceof DOMException && error.name === "AbortError")) {
        this.setState({ phase: "error", message: error instanceof Error ? error.message : String(error) });
      }
      throw error;
    } finally {
      if (this.remotePlayback === controller) this.remotePlayback = undefined;
      if (this.audioContext === context) this.audioContext = undefined;
      await this.releaseContext(context);
    }
  }

  /** A host clip that never arrives must not hold the reply queue; stop cancels it at once. */
  private async untilReceived<T>(work: Promise<T>, controller: AbortController, deadlineMs: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const stopped = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error("Host speech did not arrive. Tap play again."));
        controller.abort();
      }, deadlineMs);
      onAbort = () => reject(new DOMException("Speech cancelled.", "AbortError"));
      controller.signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      return await Promise.race([work, stopped]);
    } finally {
      clearTimeout(timer);
      if (onAbort) controller.signal.removeEventListener("abort", onAbort);
    }
  }

  /** Fails a render that never answered, then discards its worker so the next tap starts clean. */
  private abandonGeneration(requestId: string): void {
    if (this.pendingRequest?.requestId !== requestId) return;
    this.pendingRequest.reject(new Error("Local speech generation timed out. Tap play again."));
    this.pendingRequest = undefined;
    this.worker?.terminate();
    this.worker = undefined;
    this.readyModels.clear();
  }

  async stop(): Promise<void> {
    this.onSpeech?.({ stop: true });
    this.playbackGeneration += 1;
    this.remotePlayback?.abort();
    this.remotePlayback = undefined;
    this.nativePlayback?.abort();
    this.nativePlayback = undefined;
    await this.native?.stop();
    if (this.pendingRequest || this.pendingChunks.size || this.pendingPrepare) {
      this.rejectPrepare?.(new DOMException("Speech setup cancelled.", "AbortError"));
      this.pendingRequest?.reject(new DOMException("Speech generation cancelled.", "AbortError"));
      this.pendingRequest = undefined;
      for (const pending of this.pendingChunks.values()) {
        pending.reject(new DOMException("Speech generation cancelled.", "AbortError"));
      }
      this.pendingChunks.clear();
      this.worker?.terminate();
      this.worker = undefined;
      this.pendingPrepare = undefined;
      this.pendingPrepareModel = undefined;
      this.readyModels.clear();
    }
    try {
      this.source?.stop();
    } catch {
      // A completed source is already stopped.
    }
    for (const source of this.streamSources) {
      try { source.stop(); } catch { /* A completed source is already stopped. */ }
    }
    this.streamSources = [];
    this.source = undefined;
    const context = this.audioContext;
    this.audioContext = undefined;
    await this.releaseContext(context);
    if (this.state.phase !== "idle") {
      this.setState({ phase: "ready", message: "Speech playback stopped." });
    }
  }

  destroy(): void {
    void this.stop().catch(() => undefined);
    this.worker?.terminate();
    this.worker = undefined;
    this.listeners.clear();
    const activated = this.activatedContext;
    this.activatedContext = undefined;
    void activated?.close().catch(() => undefined);
  }

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    if (typeof Worker === "undefined") {
      throw new Error("This client cannot run local speech playback.");
    }
    const worker = new Worker(new URL("./localTts.worker.js", import.meta.url), { type: "module" });
    worker.addEventListener("message", (event: MessageEvent<WorkerMessage>) => {
      const message = event.data;
      if (message.type === "status" || message.type === "progress") {
        this.setState({
          phase: message.phase ?? this.state.phase,
          message: message.message ?? this.state.message,
          currentBytes: message.currentBytes,
          totalBytes: message.totalBytes,
        });
      } else if (message.type === "audio" && message.requestId && message.audio && message.sampleRate) {
        const payload = { samples: new Float32Array(message.audio), sampleRate: message.sampleRate };
        const queued = message.requestId ? this.pendingChunks.get(message.requestId) : undefined;
        if (queued) {
          this.pendingChunks.delete(message.requestId!);
          queued.resolve(payload);
          return;
        }
        if (message.requestId !== this.pendingRequest?.requestId) return;
        const pending = this.pendingRequest;
        if (!pending) return;
        this.pendingRequest = undefined;
        pending.resolve(payload);
      } else if (message.type === "error" && message.requestId) {
        const queued = this.pendingChunks.get(message.requestId);
        if (queued) {
          this.pendingChunks.delete(message.requestId);
          const error = new Error(message.message ?? "Local speech generation failed.");
          queued.reject(error);
          return;
        }
        if (message.requestId !== this.pendingRequest?.requestId) return;
        const pending = this.pendingRequest;
        if (!pending) return;
        this.pendingRequest = undefined;
        const error = new Error(message.message ?? "Local speech generation failed.");
        this.setState({ phase: "error", message: error.message });
        pending.reject(error);
      }
    });
    worker.addEventListener("error", (event) => {
      const error = new Error(event.message || "Local speech worker failed.");
      this.rejectPrepare?.(error);
      this.pendingRequest?.reject(error);
      this.pendingRequest = undefined;
      this.setState({ phase: "error", message: error.message });
    });
    this.worker = worker;
    return worker;
  }

  private setState(state: LocalTtsState): void {
    this.state = state;
    for (const listener of this.listeners) listener(this.snapshot);
  }

  private assertCurrentPlayback(generation: number): void {
    if (generation !== this.playbackGeneration) {
      throw new DOMException("Speech playback cancelled.", "AbortError");
    }
  }

  private generatePocketChunkInWorker(
    text: string,
    voice: KittenVoice,
    speed: number,
  ): Promise<{ samples: Float32Array; sampleRate: number }> {
    const requestId = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      this.pendingChunks.set(requestId, { resolve, reject });
      this.ensureWorker().postMessage({
        type: "generate",
        requestId,
        model: "pocket",
        text,
        voice,
        speed,
      });
    });
  }

  private schedulePcm(context: AudioContext, samples: Int16Array, playhead: { time: number }, sources: AudioBufferSourceNode[]): void {
    const buffer = context.createBuffer(1, samples.length, 24_000);
    const channel = buffer.getChannelData(0);
    for (let index = 0; index < samples.length; index += 1) channel[index] = samples[index]! / 32_768;
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(this.speechOutput(context));
    const now = typeof context.currentTime === "number" ? context.currentTime : 0;
    const startAt = Math.max(playhead.time, now);
    source.start(startAt);
    playhead.time = startAt + samples.length / 24_000;
    this.heardClips.push({ at: startAt, seconds: samples.length / 24_000 });
    sources.push(source);
    this.streamSources.push(source);
    this.source = source;
  }

  private waitForPlayhead(context: AudioContext, endTime: number, sources: AudioBufferSourceNode[], signal: AbortSignal): Promise<void> {
    const last = sources.at(-1);
    if (!last) return Promise.resolve();
    const now = typeof context.currentTime === "number" ? context.currentTime : 0;
    // A slow stream can finish playing before its end is announced; `ended` has already fired.
    if (now >= endTime) return Promise.resolve();
    return waitUntilEnded(last, endTime - now, signal, () => this.floor === "pause");
  }

  private async playSamples(
    context: AudioContext,
    samples: Float32Array,
    sampleRate: number,
    speed: number,
    model: TtsModelId,
  ): Promise<void> {
    const buffer = context.createBuffer(1, samples.length, sampleRate);
    buffer.copyToChannel(new Float32Array(samples), 0);
    const source = context.createBufferSource();
    source.buffer = buffer;
    if (model === "pocket") source.playbackRate.value = speed;
    source.connect(this.speechOutput(context));
    this.source = source;
    await playToEnd(source, samples.length / sampleRate / (model === "pocket" ? speed : 1));
    if (this.source === source) this.source = undefined;
  }
}

// A resume promise can stay pending indefinitely when iOS interrupts audio.
// Start it within the gesture, but let a later tap try again.
async function unlockOutput(context: AudioContext, output: Promise<void>): Promise<void> {
  const resumed = context.state === "running" ? Promise.resolve() : context.resume();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.all([resumed, output]),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Audio did not resume. Tap play again.")), 5000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// iOS may interrupt Web Audio without dispatching ended. Release the queue
// even when the platform loses that event or the user hangs up mid-sentence.
function pcmSamples(pcm: Uint8Array): Int16Array {
  if (pcm.byteLength < 2 || pcm.byteLength % 2 !== 0) throw new Error("Call speech audio is not 16-bit.");
  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  const samples = new Int16Array(pcm.byteLength / 2);
  for (let index = 0; index < samples.length; index += 1) samples[index] = view.getInt16(index * 2, true);
  return samples;
}

function waitUntilEnded(source: AudioBufferSourceNode, seconds: number, signal?: AbortSignal, held = () => false): Promise<void> {
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout>;
    // A reply held for the caller is not stalled; its remaining time starts over when released.
    const watch = () => {
      let paused = false;
      const check = () => {
        if (held()) { paused = true; timer = setTimeout(check, 1000); }
        else if (paused) watch();
        else finish(new Error("Speech playback stalled."));
      };
      timer = setTimeout(check, seconds * 1000 + 3000);
    };
    const finish = (error?: Error) => {
      clearTimeout(timer);
      source.removeEventListener("ended", ended);
      signal?.removeEventListener("abort", abort);
      if (!error) return resolve();
      try { source.stop(); } catch { /* Already stopped. */ }
      reject(error);
    };
    const ended = () => finish();
    const abort = () => finish(new DOMException("Speech playback cancelled.", "AbortError"));
    watch();
    if (signal?.aborted) return abort();
    signal?.addEventListener("abort", abort, { once: true });
    source.addEventListener("ended", ended, { once: true });
  });
}

function playToEnd(source: AudioBufferSourceNode, seconds: number, signal?: AbortSignal, held?: () => boolean): Promise<void> {
  try { source.start(); }
  catch (error) { return Promise.reject(error instanceof Error ? error : new Error(String(error))); }
  return waitUntilEnded(source, seconds, signal, held);
}

function validateGeneratedSpeech(samples: Float32Array, sampleRate: number): void {
  if (!Number.isInteger(sampleRate) || sampleRate < 8_000 || sampleRate > 96_000) {
    throw new Error("Local speech generated an unsupported sample rate.");
  }
  if (samples.length < Math.floor(sampleRate * 0.04)) {
    throw new Error("Local speech generated incomplete audio.");
  }
  let peak = 0;
  for (const sample of samples) {
    if (!Number.isFinite(sample)) {
      throw new Error("Local speech generated invalid audio.");
    }
    peak = Math.max(peak, Math.abs(sample));
  }
  if (peak <= 1e-6) {
    throw new Error("Local speech generated silent audio.");
  }
}
