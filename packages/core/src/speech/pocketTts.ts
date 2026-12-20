/** The published Pocket ONNX runtime owns inference; this adapter owns playback progress. */
import { Pipeline } from "pocket-tts-onnx";
import { fadeOutTail, splitPocketSpeechText } from "./pocketSpeechChunks.js";
import * as ort from "pocket-onnxruntime/wasm";
import wasmModule from "pocket-onnxruntime/ort-wasm-simd-threaded.mjs?url";
import wasmBinary from "pocket-onnxruntime/ort-wasm-simd-threaded.wasm?url";

// Immutable model export. No Python, host connection, or third-party JS CDN is used.
const MODEL_ROOT = "https://huggingface.co/thewh1teagle/pocket-tts-onnx/resolve/110f5251188e9407b4f724acdd8b0dfd0b20692a/en/";
let pipeline: Pipeline | undefined;
let cloned = false;

export async function preparePocket(reference?: Float32Array): Promise<void> {
  if (pipeline && cloned) return;
  ort.env.wasm.wasmPaths = { mjs: wasmModule, wasm: wasmBinary };
  self.postMessage({ type: "status", phase: "loading", message: "Preparing Pocket TTS on this device…" });
  pipeline ??= await Pipeline.load({ language: "english", modelsUrl: MODEL_ROOT, threads: 1,
    onProgress: (_stage, progress) => self.postMessage({ type: "progress", phase: progress.cached ? "loading" : "downloading",
      message: progress.cached ? "Loading saved Pocket TTS…" : "Downloading Pocket TTS…",
      currentBytes: progress.loaded, totalBytes: progress.total || undefined }),
  });
  if (!reference) throw new Error("Choose a reference voice before preparing Pocket TTS.");
  self.postMessage({ type: "status", phase: "loading", message: "Preparing your reference voice on this device…" });
  // Keep conditioning only in this worker; reference audio is never uploaded.
  voice = await pipeline.clone(reference);
  cloned = true;
}
let voice: Float32Array | undefined;
export async function generatePocket(text: string): Promise<Float32Array> {
  if (!pipeline || !voice) throw new Error("Pocket TTS is not prepared yet.");
  const parts = splitPocketSpeechText(text);
  const segments: Float32Array[] = [];
  for (let index = 0; index < parts.length; index += 1) {
    const audio = await generatePocketChunk(parts[index]!);
    if (index < parts.length - 1) fadeOutTail(audio, 24_000);
    segments.push(audio);
  }
  const length = segments.reduce((total, part) => total + part.length, 0);
  const output = new Float32Array(length);
  let offset = 0;
  for (const segment of segments) {
    output.set(segment, offset);
    offset += segment.length;
  }
  return output;
}

export async function generatePocketChunk(text: string): Promise<Float32Array> {
  if (!pipeline || !voice) throw new Error("Pocket TTS is not prepared yet.");
  const chunks: Float32Array[] = [];
  let length = 0;
  for await (const frame of pipeline.stream(text, { voice })) {
    length += frame.length;
    if (length > 24_000 * 120) throw new Error("On-device speech exceeded two minutes. Use Host speech for this message.");
    chunks.push(frame);
  }
  const audio = new Float32Array(length);
  let offset = 0;
  for (const chunk of chunks) { audio.set(chunk, offset); offset += chunk.length; }
  return audio;
}
