/** A call's microphone. `audio` receives base64 PCM16 mono at 16 kHz. */
export interface CallAudioSource {
  /** How loud each side is, 0 to 1, about ten times a second. */
  onLevel?: (level: number, side: "input" | "output") => void;
  /** The native layer owns capture and playback, so no PCM crosses the web view. */
  nativeAudio?: boolean;
  /** Reads the native call state again, after the page was suspended. */
  refresh?(): Promise<void>;
  start(callId: string, audio: (pcm: string) => void, state: (value: { active: boolean; muted: boolean; speaker: boolean; error?: string }) => void): Promise<void>;
  stop(): Promise<void>;
  mute(enabled: boolean): Promise<void>;
  speaker(enabled: boolean): Promise<void>;
}

/**
 * Browser input mechanism only. No VAD, transcripts or conversation loop.
 * The reply plays in this same page, so the browser's own echo canceller
 * removes it from the microphone.
 */
export class BrowserCallAudio implements CallAudioSource {
  /** Each app passes its own bundled `callPcmWorklet.js`: the app CSP allows no inline script. */
  constructor(private readonly workletUrl: string) {}
  onLevel?: CallAudioSource["onLevel"];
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
    if (!navigator.mediaDevices?.getUserMedia) throw new Error("This device does not offer microphone access here.");
    const context = new AudioContext({ sampleRate: 16000 });
    this.context = context;
    await context.resume();
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true }, video: false })
      .catch((error: DOMException) => {
        throw new Error(error?.name === "NotAllowedError" ? "Allow microphone access for Avatar, then call again."
          : error?.name === "NotFoundError" ? "No microphone was found. Connect one, then call again." : "The microphone could not be opened.");
      });
    if (this.ended) { stream.getTracks().forEach(track => track.stop()); return; }
    this.stream = stream;
    stream.getAudioTracks().forEach(track => {
      track.enabled = !this.muted;
      track.addEventListener("ended", () => {
        if (!this.ended) state({ active: false, muted: this.muted, speaker: this.speakerOn, error: "The microphone was disconnected." });
      });
    });
    await context.audioWorklet.addModule(this.workletUrl);
    if (this.ended) return;
    const processor = new AudioWorkletNode(context, "assistant-call-pcm");
    this.processor = processor;
    processor.port.onmessage = event => {
      if (this.ended) return;
      const bytes = new Uint8Array(event.data as ArrayBuffer);
      if (this.onLevel) {
        const samples = new Int16Array(event.data as ArrayBuffer);
        this.onLevel(Math.sqrt(Math.min(1, Math.sqrt(samples.reduce((sum, sample) => sum + sample * sample, 0) / samples.length) / 4000)), "input");
      }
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
