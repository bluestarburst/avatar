/// <reference lib="webworker" />

import { unzipSync } from "fflate";
import * as ort from "onnxruntime-web/wasm";
import ortWasmModuleUrl from "onnxruntime-web/ort-wasm-simd-threaded.mjs?url";
import ortWasmBinaryUrl from "onnxruntime-web/ort-wasm-simd-threaded.wasm?url";
import { phonemize } from "phonemizer";

const MODEL_REVISION = "84781d74e29ee25217551556398b42f80593a813";
const MODEL_ROOT = `https://huggingface.co/KittenML/kitten-tts-nano-0.8-int8/resolve/${MODEL_REVISION}`;
const MODEL_FILE = {
  name: "kitten_tts_nano_v0_8.onnx",
  bytes: 24_369_971,
  sha256: "f7b0afcbee92870b32b8e0276d855b954dc25470c9f051b376ac7eee537c76fc",
};
const VOICES_FILE = {
  name: "voices.npz",
  bytes: 3_278_902,
  sha256: "8aa7cee235abb0739cb51e6559685f65a4dacd95568833d05699b1633f519b3f",
};
const KOKORO_REVISION = "1939ad2a8e416c0acfeecc08a694d14ef25f2231";
const KOKORO_ROOT =
  `https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX/resolve/${KOKORO_REVISION}`;
const KOKORO_MODEL_FILE = {
  name: "onnx/model_quantized.onnx",
  bytes: 92_361_116,
  sha256: "fbae9257e1e05ffc727e951ef9b9c98418e6d79f1c9b6b13bd59f5c9028a1478",
};
const KOKORO_VOICE_FILE = {
  name: "voices/af_heart.bin",
  bytes: 522_240,
  sha256: "d583ccff3cdca2f7fae535cb998ac07e9fcb90f09737b9a41fa2734ec44a8f0b",
};
const SYMBOLS = [
  "$",
  ...`;:,.!?¡¿—…"«»"" `,
  ..."ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz",
  ..."ɑɐɒæɓʙβɔɕçɗɖðʤəɘɚɛɜɝɞɟʄɡɠɢʛɦɧħɥʜɨɪʝɭɬɫɮʟɱɯɰŋɳɲɴøɵɸθœɶʘɹɺɾɻʀʁɽʂʃʈʧʉʊʋⱱʌɣɤʍχʎʏʑʐʒʔʡʕʢǀǁǂǃˈˌːˑʼʴʰʱʲʷˠˤ˞↓↑→↗↘'̩'ᵻ",
];
const SYMBOL_INDEX = new Map(SYMBOLS.map((symbol, index) => [symbol, index]));
const VOICE_ALIASES = {
  Bella: "expr-voice-2-f",
  Jasper: "expr-voice-2-m",
  Luna: "expr-voice-3-f",
  Bruno: "expr-voice-3-m",
  Rosie: "expr-voice-4-f",
  Hugo: "expr-voice-4-m",
  Kiki: "expr-voice-5-f",
  Leo: "expr-voice-5-m",
} as const;
const SPEED_PRIORS: Record<string, number> = {
  "expr-voice-2-f": 0.8,
  "expr-voice-2-m": 0.8,
  "expr-voice-3-m": 0.8,
  "expr-voice-3-f": 0.8,
  "expr-voice-4-m": 0.9,
  "expr-voice-4-f": 0.8,
  "expr-voice-5-m": 0.8,
  "expr-voice-5-f": 0.8,
};

type VoiceData = { data: Float32Array; shape: [number, number] };
type TtsModelId = "kitten" | "kokoro" | "pocket";
type WorkerRequest =
  | { type: "prepare"; model?: TtsModelId; reference?: ArrayBuffer }
  | {
      type: "generate";
      requestId: string;
      model?: TtsModelId;
      text: string;
      voice: keyof typeof VOICE_ALIASES;
      speed: number;
    };

let session: ort.InferenceSession | undefined;
let voices: Record<string, VoiceData> = {};
let kokoro: import("kokoro-js").KokoroTTS | undefined;

self.addEventListener("message", (event: MessageEvent<WorkerRequest>) => {
  void handle(event.data).catch((error) => {
    self.postMessage({
      type: "error",
      requestId: event.data.type === "generate" ? event.data.requestId : undefined,
      message: error instanceof Error ? error.message : String(error),
    });
  });
});

async function handle(message: WorkerRequest): Promise<void> {
  const model = message.model ?? "kitten";
  if (model === "pocket") {
    const { preparePocket, generatePocket } = await import("./pocketTts.js");
    if (message.type === "prepare") {
      await preparePocket(message.reference ? new Float32Array(message.reference) : undefined);
      self.postMessage({ type: "ready" });
    } else {
      const { generatePocketChunk } = await import("./pocketTts.js");
      const { fadeOutTail, splitPocketSpeechText } = await import("./pocketSpeechChunks.js");
      const chunks = splitPocketSpeechText(message.text);
      const audioChunks: Float32Array[] = [];
      for (let index = 0; index < chunks.length; index += 1) {
        self.postMessage({
          type: "progress",
          requestId: message.requestId,
          current: index + 1,
          total: chunks.length,
          message: `Generating speech ${index + 1} of ${chunks.length}…`,
        });
        const audio = await generatePocketChunk(chunks[index]!);
        if (index < chunks.length - 1) fadeOutTail(audio, 24_000);
        audioChunks.push(audio);
      }
      const sampleCount = audioChunks.reduce((total, chunk) => total + chunk.length, 0);
      const audio = new Float32Array(sampleCount);
      let offset = 0;
      for (const chunk of audioChunks) {
        audio.set(chunk, offset);
        offset += chunk.length;
      }
      self.postMessage({ type: "audio", requestId: message.requestId, sampleRate: 24_000, audio: audio.buffer }, [audio.buffer]);
    }
    return;
  }
  if (message.type === "prepare") {
    await prepare(model);
    return;
  }
  await prepare(model);
  if (model === "kokoro") {
    const audio = await generateKokoro(message.text, message.speed);
    self.postMessage({
      type: "audio",
      requestId: message.requestId,
      sampleRate: 24_000,
      audio: audio.buffer,
    }, [audio.buffer]);
    return;
  }
  const chunks = chunkText(message.text);
  const audioChunks: Float32Array[] = [];
  for (let index = 0; index < chunks.length; index += 1) {
    self.postMessage({
      type: "progress",
      requestId: message.requestId,
      current: index + 1,
      total: chunks.length,
      message: `Generating speech ${index + 1} of ${chunks.length}…`,
    });
    audioChunks.push(await generateChunk(chunks[index]!, message.voice, message.speed));
  }
  const sampleCount = audioChunks.reduce((total, chunk) => total + chunk.length, 0);
  const audio = new Float32Array(sampleCount);
  let offset = 0;
  for (const chunk of audioChunks) {
    audio.set(chunk, offset);
    offset += chunk.length;
  }
  self.postMessage({
    type: "audio",
    requestId: message.requestId,
    sampleRate: 24_000,
    audio: audio.buffer,
  }, [audio.buffer]);
}

async function prepare(model: TtsModelId): Promise<void> {
  if (model === "kokoro") {
    await prepareKokoro();
    return;
  }
  if (session) {
    self.postMessage({ type: "ready" });
    return;
  }
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.wasmPaths = {
    mjs: ortWasmModuleUrl,
    wasm: ortWasmBinaryUrl,
  };
  self.postMessage({ type: "status", phase: "downloading", message: "Preparing KittenTTS Nano…" });
  const [modelBytes, voiceArchive] = await Promise.all([
    downloadVerified(MODEL_FILE, 0),
    downloadVerified(VOICES_FILE, MODEL_FILE.bytes),
  ]);
  voices = parseVoices(voiceArchive);
  self.postMessage({ type: "status", phase: "loading", message: "Loading the local TTS model…" });
  session = await ort.InferenceSession.create(modelBytes, {
    executionProviders: ["wasm"],
  });
  self.postMessage({ type: "ready" });
}

async function prepareKokoro(): Promise<void> {
  if (kokoro) {
    self.postMessage({ type: "ready" });
    return;
  }
  self.postMessage({
    type: "status",
    phase: "downloading",
    message: "Preparing the optional Kokoro-82M quality pack…",
  });
  const totalBytes = KOKORO_MODEL_FILE.bytes + KOKORO_VOICE_FILE.bytes;
  const [modelBytes, voiceBytes] = await Promise.all([
    downloadVerifiedUrl(
      KOKORO_MODEL_FILE,
      `${KOKORO_ROOT}/${KOKORO_MODEL_FILE.name}`,
      0,
      totalBytes,
    ),
    downloadVerifiedUrl(
      KOKORO_VOICE_FILE,
      `${KOKORO_ROOT}/${KOKORO_VOICE_FILE.name}`,
      KOKORO_MODEL_FILE.bytes,
      totalBytes,
    ),
  ]);
  if ("caches" in self) {
    const transformerCache = await caches.open("transformers-cache");
    await transformerCache.put(
      `${KOKORO_ROOT}/${KOKORO_MODEL_FILE.name}`,
      new Response(modelBytes, { headers: { "content-length": String(modelBytes.byteLength) } }),
    );
    const voiceCache = await caches.open("kokoro-voices");
    await voiceCache.put(
      "https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX/resolve/main/voices/af_heart.bin",
      new Response(voiceBytes, { headers: { "content-length": String(voiceBytes.byteLength) } }),
    );
  }
  const [{ KokoroTTS }, { env: transformersEnv }] = await Promise.all([
    import("kokoro-js"),
    import("@huggingface/transformers"),
  ]);
  transformersEnv.remotePathTemplate = `{model}/resolve/${KOKORO_REVISION}/`;
  kokoro = await KokoroTTS.from_pretrained(
    "onnx-community/Kokoro-82M-v1.0-ONNX",
    {
      dtype: "q8",
      device: "wasm",
      progress_callback: (progress) => {
        const value = progress as { loaded?: number; total?: number; status?: string };
        self.postMessage({
          type: "progress",
          phase: value.status === "ready" ? "loading" : "downloading",
          currentBytes: value.loaded,
          totalBytes: value.total,
          message: "Downloading the optional Kokoro-82M quality pack…",
        });
      },
    },
  );
  self.postMessage({ type: "ready" });
}

async function generateKokoro(text: string, speed: number): Promise<Float32Array> {
  if (!kokoro) throw new Error("Kokoro-82M is not ready.");
  const chunks = chunkText(text, 450);
  const generated: Float32Array[] = [];
  for (let index = 0; index < chunks.length; index += 1) {
    self.postMessage({
      type: "progress",
      current: index + 1,
      total: chunks.length,
      message: `Generating quality speech ${index + 1} of ${chunks.length}…`,
    });
    const audio = await kokoro.generate(chunks[index]!, { voice: "af_heart", speed });
    generated.push(new Float32Array(audio.audio));
  }
  const size = generated.reduce((total, chunk) => total + chunk.length, 0);
  const output = new Float32Array(size);
  let offset = 0;
  for (const chunk of generated) {
    output.set(chunk, offset);
    offset += chunk.length;
  }
  return output;
}

async function downloadVerified(
  file: typeof MODEL_FILE,
  completedBefore: number,
): Promise<ArrayBuffer> {
  const url = `${MODEL_ROOT}/${file.name}`;
  return downloadVerifiedUrl(
    file,
    url,
    completedBefore,
    MODEL_FILE.bytes + VOICES_FILE.bytes,
  );
}

async function downloadVerifiedUrl(
  file: { name: string; bytes: number; sha256: string },
  url: string,
  completedBefore: number,
  totalBytes: number,
): Promise<ArrayBuffer> {
  const cache = "caches" in self ? await caches.open("assistant-local-models-v1") : undefined;
  const cached = await cache?.match(url);
  if (cached) {
    const buffer = await cached.arrayBuffer();
    if (
      buffer.byteLength === file.bytes
      && hex(await crypto.subtle.digest("SHA-256", buffer)) === file.sha256
    ) {
      return buffer;
    }
    await cache?.delete(url);
  }
  const response = await fetch(url);
  if (!response.ok || !response.body) {
    throw new Error(`Could not download ${file.name}: HTTP ${response.status}.`);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let downloaded = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    downloaded += value.length;
    if (downloaded > file.bytes) {
      throw new Error(`${file.name} exceeded its pinned size.`);
    }
    chunks.push(value);
    self.postMessage({
      type: "progress",
      currentBytes: completedBefore + downloaded,
      totalBytes,
      message: "Downloading the local TTS model…",
    });
  }
  if (downloaded !== file.bytes) {
    throw new Error(`${file.name} did not match its pinned size.`);
  }
  const bytes = new Uint8Array(downloaded);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  const digest = hex(await crypto.subtle.digest("SHA-256", bytes));
  if (digest !== file.sha256) {
    throw new Error(`${file.name} failed checksum verification.`);
  }
  await cache?.put(url, new Response(bytes, {
    headers: {
      "content-length": String(file.bytes),
      "x-assistant-sha256": file.sha256,
    },
  }));
  return bytes.buffer;
}

async function generateChunk(
  text: string,
  voice: keyof typeof VOICE_ALIASES,
  speed: number,
): Promise<Float32Array> {
  if (!session) throw new Error("KittenTTS is not ready.");
  const voiceId = VOICE_ALIASES[voice];
  const voiceData = voices[voiceId];
  if (!voiceData) throw new Error(`Voice ${voice} is unavailable.`);
  const segments = text.split(/(\s*[;:,.!?¡¿—…"«»""()[\]{}]+\s*)+/g).filter(Boolean);
  const phonemeSegments = await Promise.all(segments.map(async (segment) =>
    /^[\s;:,.!?¡¿—…"«»""()[\]{}]+$/.test(segment)
      ? segment
      : (await phonemize(segment, "en-us")).join(" ")
  ));
  const phonemeTokens = phonemeSegments.join("")
    .match(/[\p{L}\p{N}_]+|[^\p{L}\p{N}_\s]/gu) ?? [];
  const tokenIds = phonemeTokens.join(" ")
    .split("")
    .flatMap((symbol) => {
      const value = SYMBOL_INDEX.get(symbol);
      return value === undefined ? [] : [value];
    });
  tokenIds.unshift(0);
  tokenIds.push(10, 0);
  const row = Math.min(text.length, voiceData.shape[0] - 1);
  const width = voiceData.shape[1];
  const style = voiceData.data.slice(row * width, (row + 1) * width);
  const output = await session.run({
    input_ids: new ort.Tensor(
      "int64",
      BigInt64Array.from(tokenIds, (value) => BigInt(value)),
      [1, tokenIds.length],
    ),
    style: new ort.Tensor("float32", style, [1, width]),
    speed: new ort.Tensor(
      "float32",
      new Float32Array([speed * (SPEED_PRIORS[voiceId] ?? 1)]),
      [1],
    ),
  });
  const raw = output[session.outputNames[0]!]?.data;
  if (!(raw instanceof Float32Array)) throw new Error("KittenTTS returned malformed audio.");
  return raw.length > 24_000 ? raw.slice(0, -5_000) : raw;
}

function parseVoices(buffer: ArrayBuffer): Record<string, VoiceData> {
  const archive = unzipSync(new Uint8Array(buffer));
  const result: Record<string, VoiceData> = {};
  for (const [filename, value] of Object.entries(archive)) {
    if (!filename.endsWith(".npy")) continue;
    const parsed = parseNpy(value);
    result[filename.replace(/\.npy$/, "")] = parsed;
  }
  return result;
}

function parseNpy(bytes: Uint8Array): VoiceData {
  if (
    bytes[0] !== 0x93
    || new TextDecoder().decode(bytes.slice(1, 6)) !== "NUMPY"
  ) {
    throw new Error("The KittenTTS voice archive contains an invalid NPY file.");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = bytes[6];
  const headerLength = version === 1 ? view.getUint16(8, true) : view.getUint32(8, true);
  const headerOffset = version === 1 ? 10 : 12;
  const header = new TextDecoder().decode(bytes.slice(headerOffset, headerOffset + headerLength));
  const dtype = header.match(/'descr'\s*:\s*'([^']+)'/)?.[1];
  const shape = header.match(/'shape'\s*:\s*\(([^)]*)\)/)?.[1]
    ?.split(",")
    .map((value) => Number.parseInt(value.trim(), 10))
    .filter(Number.isFinite) ?? [];
  const raw = bytes.slice(headerOffset + headerLength);
  const aligned = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
  let data: Float32Array;
  if (dtype === "<f4" || dtype === "float32") {
    data = new Float32Array(aligned);
  } else if (dtype === "<f8" || dtype === "float64") {
    data = Float32Array.from(new Float64Array(aligned));
  } else {
    throw new Error(`Unsupported KittenTTS voice dtype: ${dtype ?? "unknown"}.`);
  }
  return { data, shape: [shape[0] ?? 1, shape[1] ?? data.length] };
}

function chunkText(text: string, maximum = 400): string[] {
  const sentences = text.trim().match(/[^.!?]*[.!?]+|[^.!?]+$/g) ?? [];
  const chunks: string[] = [];
  for (const sentence of sentences) {
    const normalized = withPunctuation(sentence.trim());
    if (!normalized) continue;
    if (normalized.length <= maximum) {
      chunks.push(normalized);
      continue;
    }
    let current = "";
    for (const word of normalized.split(/\s+/)) {
      if (current.length + word.length + 1 <= maximum) {
        current += `${current ? " " : ""}${word}`;
      } else {
        if (current) chunks.push(withPunctuation(current));
        current = word;
      }
    }
    if (current) chunks.push(withPunctuation(current));
  }
  if (chunks.length === 0) throw new Error("Text is required for speech.");
  return chunks;
}

function withPunctuation(text: string): string {
  if (!text) return "";
  return ".!?,;:".includes(text.at(-1) ?? "") ? text : `${text}.`;
}

function hex(buffer: ArrayBuffer): string {
  return [...new Uint8Array(buffer)]
    .map((value) => value.toString(16).padStart(2, "0"))
    .join("");
}

export {};
