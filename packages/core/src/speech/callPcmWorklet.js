/* Fixed 100 ms PCM16 input frames. Hermes, never this worklet, detects speech. */
class AssistantCallPcm extends AudioWorkletProcessor {
  constructor() { super(); this.samples = new Int16Array(1600); this.used = 0; this.phase = 0; }
  process(inputs) {
    const input = inputs[0]?.[0];
    if (!input) return true;
    const step = sampleRate / 16000;
    for (; this.phase < input.length; this.phase += step) {
      this.samples[this.used++] = Math.round(Math.max(-1, Math.min(1, input[Math.floor(this.phase)])) * 32767);
      if (this.used === 1600) {
        this.port.postMessage(this.samples.buffer, [this.samples.buffer]);
        this.samples = new Int16Array(1600); this.used = 0;
      }
    }
    this.phase -= input.length;
    return true;
  }
}
registerProcessor("assistant-call-pcm", AssistantCallPcm);
