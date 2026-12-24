import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it.each([16000, 44100, 48000])("emits ordered 100 ms PCM16 microphone packets at %i Hz", sampleRate => {
  const frames: Int16Array[] = [];
  let processor!: { process(inputs: Float32Array[][]): boolean };
  const code = readFileSync(fileURLToPath(import.meta.url).replace(/tests[\\/]call-pcm-worklet.test.ts$/, "src/speech/callPcmWorklet.js"), "utf8");
  runInNewContext(code, {
    sampleRate,
    AudioWorkletProcessor: class {
      port = { postMessage: (buffer: ArrayBuffer) => frames.push(new Int16Array(buffer)) };
    },
    registerProcessor: (_name: string, Worklet: new () => typeof processor) => { processor = new Worklet(); },
  });
  for (let offset = 0; offset < sampleRate; offset += 128) {
    const samples = Float32Array.from({ length: Math.min(128, sampleRate - offset) },
      (_, n) => (offset + n) / sampleRate);
    expect(processor.process([[samples]])).toBe(true);
    if (offset + samples.length < sampleRate / 10 - 4) expect(frames).toHaveLength(0);
  }
  expect(frames).toHaveLength(10);
  frames.forEach((frame, i) => {
    expect(frame.byteLength).toBe(3200);
    expect(Math.abs(frame[0]! - 32767 * i / 10)).toBeLessThan(3);
  });
});
