import type { EngineSnapshot, LoadOptions, ModelFamily, ModelVariant } from "./localEngines.js";

/**
 * Assistant's curated local model families and the default it recommends for
 * a device's memory tier. Each family maps to the exact build every engine
 * serves: an Ollama tag, a row in Hermes' llama.cpp catalog, Hugging Face
 * GGUF files Hermes downloads through its browsed-download route, a build
 * Avatar prepares and serves with Strata, or a Strata family the user runs in
 * their own Strata. Engines
 * still own fit math and the context ladder; this map only decides what is
 * offered and what is marked as the default.
 */

export type CuratedEngineId = "ollama" | "llamacpp" | "strata" | "avatar-llama";

/** One Hugging Face file Avatar's llama.cpp saves into its model folder. */
export interface AvatarLlamaFile {
  repo: string;
  path: string;
  /** Name in the model folder; a split model's parts keep the `-0000N-of-0000M` names. */
  saveAs: string;
  sha256?: string;
}

/** How Avatar's own llama.cpp downloads and serves a variant. Memory-dependent choices stay in the engine. */
export interface AvatarLlamaServe {
  files: readonly AvatarLlamaFile[];
  /** The file the server opens: the first part of a split. */
  file: string;
  /** Largest window; the engine serves a smaller one only when memory requires it. */
  window: number;
  spec?: "mtp";
  draftMax?: number;
  /** Read lookup tables (Qwen4's n-gram table) from disk instead of memory. */
  lazy?: boolean;
  /** Dense models: the engine picks the largest window that stays on the GPU; `window` is the target. */
  fitWindow?: boolean;
  /** KV cache type; unset lets the engine choose. */
  kv?: "q8_0" | "q4_0";
  /** Vision projector among `files`, saved as `mmproj-…`. */
  mmproj?: string;
  /** The model's recommended sampling, for requests that do not set it. */
  sampling?: { temperature: number; topP: number; topK: number; minP: number };
}

/** How Avatar prepares and serves a build with Strata, as the `assistant_desktop_strata` command takes it. */
export interface StrataBuild {
  /** Strata's `--family` and `--model`. */
  family: string;
  build: string;
  window: number;
  /** Conversations served at once. */
  parallel: number;
  /** Disk space the download and Strata's prepared copy take together. */
  diskBytes: number;
  sampling?: AvatarLlamaServe["sampling"];
  /** Files Avatar llama.cpp may already have, and Strata's names for them; Strata checks their hashes. */
  reuse?: readonly { file: string; saveAs: string }[];
}

export interface CuratedVariant {
  engine: CuratedEngineId;
  /** Quantization or tag shown in the variant selector, e.g. `UD-IQ4_XS`. */
  quantization: string;
  /**
   * The engine's model id: the Ollama tag, the Hermes model id (the GGUF file
   * stem without a split suffix) for llama.cpp and Avatar's Strata builds, or
   * Strata's `--family` name for a model only the user's own Strata serves.
   */
  model: string;
  /** Hermes' llama.cpp catalog row that serves this variant. */
  hermesCatalogId?: string;
  /** Hugging Face files for a llama.cpp variant Hermes' catalog does not list. */
  files?: { repo: string; paths: readonly string[] };
  downloadBytes?: number;
  /** Lowest engine that serves it: an Ollama version or a llama.cpp build such as `b11370`. */
  minEngine?: string;
  /** Needs a llama.cpp fork rather than stock llama.cpp. */
  engineBuild?: "prismml";
  /** Ollama checks the model can serve before offering it to profiles. */
  verifyOnSetup?: boolean;
  /** Strata: the smallest system memory plus graphics memory, in GB, it runs in. */
  minimumMemoryGb?: number;
  /** Strata: the build Avatar runs, and the smallest graphics card it is offered for, in GB. */
  strata?: StrataBuild;
  minimumGpuGb?: number;
  /** Avatar llama.cpp: files and launch request. */
  serve?: AvatarLlamaServe;
}

export interface CuratedFamily {
  familyId: string;
  label: string;
  description: string;
  /** Trained context window. */
  nativeContextTokens: number;
  /** KV cache is cheap enough (hybrid or sparse attention) to offer 256K by default. */
  cheapKv: boolean;
  /** Smallest system memory, in GB, to offer the family on Ollama. */
  minimumMemoryGb: number;
  capabilities?: readonly string[];
  variants: readonly CuratedVariant[];
}

const K = 1024;
/** Hermes' ladder target: compression becomes the exception from here. */
export const LADDER_TARGET_TOKENS = 144 * K;
/** Where KV is cheap the default window may reach 256K. */
export const CHEAP_KV_CONTEXT_TOKENS = 256 * K;

const hf = (repo: string, ...paths: string[]) => ({ repo, paths });
/** The sampling Qwen recommends for its thinking models, which Hermes' presets also use. */
const QWEN_SAMPLING = { temperature: 1, topP: 0.95, topK: 20, minP: 0 } as const;
const GEMMA_SAMPLING = { temperature: 1, topP: 0.95, topK: 64, minP: 0 } as const;
/**
 * Qwen4 at 0.6: on Avatar's handoff and chat suite it scored the same as 1.0 in blind grading, kept
 * variety close to 1.0, and decoded faster (better MTP acceptance). 0.3 repeated itself more.
 */
const QWEN4_SAMPLING = { ...QWEN_SAMPLING, temperature: 0.6 } as const;
/** A Hugging Face file for Avatar llama.cpp, saved under its own name. */
const file = (repo: string, path: string, sha256: string, saveAs = path.split("/").pop()!): AvatarLlamaFile => ({ repo, path, saveAs, sha256 });
/** A vision projector, saved as `mmproj-<model>.gguf` so it is removed with its model. */
const projector = (repo: string, path: string, sha256: string, model: string): AvatarLlamaFile =>
  file(repo, path, sha256, `mmproj-${model}.gguf`);

/** Files every GSQ-RCO build of Qwen4 shares: the n-gram table and the vision projector. */
const QWEN4_SHARED_BYTES = 21_760_487_616 + 902_822_048;
/**
 * A GSQ-RCO build of Qwen4 on Strata. Its id is the one Avatar llama.cpp gives the same files, so a
 * saved or enrolled selection keeps working whichever engine serves it. Strata keeps a converted copy
 * of the weights beside the download, about 2.5 GB more than the weights with its pack and draft layer.
 */
function strataQwen4(build: string, weightsBytes: number, minimumGpuGb: number, window: number, parallel: number): CuratedVariant {
  const model = `Qwen4-35B-A3B-${build}`;
  return {
    engine: "strata", quantization: build.replace("RCO-", "RCO "), model, minimumGpuGb, minimumMemoryGb: minimumGpuGb + 32,
    downloadBytes: weightsBytes + QWEN4_SHARED_BYTES,
    strata: {
      family: "qwen4-35b-a3b", build, window, parallel, diskBytes: 2 * weightsBytes + QWEN4_SHARED_BYTES + 2_500_000_000,
      sampling: QWEN4_SAMPLING,
      reuse: [
        { file: `${model}-00001-of-00002.gguf`, saveAs: `${model}-00001-of-00002.gguf` },
        { file: "Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS-00002-of-00002.gguf", saveAs: "Qwen4-35B-A3B-UD-Q6_K_XL-00002-of-00002.gguf" },
      ],
    },
  };
}

export const CURATED_MODEL_FAMILIES: readonly CuratedFamily[] = [
  {
    familyId: "qwen4-35b-a3b",
    label: "Qwen4 35B-A3B",
    description: "Mixture-of-experts with n-gram embeddings and built-in MTP; long context stays cheap",
    nativeContextTokens: 1024 * K,
    cheapKv: true,
    minimumMemoryGb: 32,
    capabilities: ["tools", "vision"],
    variants: [
      // Best first: Auto set up takes the first one the graphics card holds.
      strataQwen4("GSQ-RCO-Q4_K_S", 20_924_383_520, 30, 256 * K, 4),
      strataQwen4("GSQ-RCO-IQ3_XXS", 15_537_914_144, 20, 256 * K, 4),
      // GSQ-RCO IQ3_XXS: 14 GB on the GPU at 100.2% of the base model's task average.
      // Its second file is the shared n-gram table, read from disk; it costs neither VRAM nor speed.
      // On a 24 GB card it serves 256K with MTP 2 and vision: 132 tok/s, 60 at 212K in context, 84 on a cached turn.
      { engine: "avatar-llama", quantization: "GSQ-RCO IQ3_XXS", model: "Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS", minEngine: "b12969",
        downloadBytes: 15_537_914_144 + 21_760_487_616 + 902_822_048,
        serve: {
          files: [
            { repo: "ISTA-DASLab/Qwen4-35B-A3B-GSQ-RCO-GGUF", path: "Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS-00001-of-00002.gguf",
              saveAs: "Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS-00001-of-00002.gguf",
              sha256: "6c9edd5ee7913f23bb57160408b0f9c7acf9d92354b84dcaba7bdbc0a0e5b033" },
            { repo: "ISTA-DASLab/Qwen4-35B-A3B-GSQ-RCO-GGUF", path: "ngram/Qwen4-35B-A3B-ngram-Q8_0.gguf",
              saveAs: "Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS-00002-of-00002.gguf",
              sha256: "537fac733dd303202d4d13e517fd27eb0726b4e6452a45ae6540fa5db067ba0e" },
            projector("ISTA-DASLab/Qwen4-35B-A3B-GSQ-RCO-GGUF", "mmproj-Qwen4-35B-A3B-BF16.gguf",
              "93d26db1c905ea7fe0635cd85ff7622c477b94dc5d6fbe3f9926a14ad123d69a", "Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS"),
          ],
          file: "Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS-00001-of-00002.gguf",
          window: 256 * K, spec: "mtp", draftMax: 2, lazy: true,
          mmproj: "mmproj-Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS.gguf", sampling: QWEN4_SAMPLING,
        } },
      // llama.cpp b12969+ for the `qwen4` pre-tokenizer (ggml-org/llama.cpp#33626).
      { engine: "llamacpp", quantization: "UD-IQ4_XS", model: "Qwen4-35B-A3B-UD-IQ4_XS", minEngine: "b12969",
        files: hf("unsloth/Qwen4-35B-A3B-GGUF", "UD-IQ4_XS/Qwen4-35B-A3B-UD-IQ4_XS-00001-of-00002.gguf", "UD-IQ4_XS/Qwen4-35B-A3B-UD-IQ4_XS-00002-of-00002.gguf"),
        downloadBytes: 32_036_540_704 },
      { engine: "llamacpp", quantization: "UD-Q4_K_XL", model: "Qwen4-35B-A3B-UD-Q4_K_XL", minEngine: "b12969",
        files: hf("unsloth/Qwen4-35B-A3B-GGUF", "UD-Q4_K_XL/Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf", "UD-Q4_K_XL/Qwen4-35B-A3B-UD-Q4_K_XL-00002-of-00002.gguf"),
        downloadBytes: 36_239_364_384 },
      { engine: "ollama", quantization: "35b-a3b", model: "qwen4:35b-a3b", minEngine: "0.40.21", downloadBytes: 37_000_000_000 },
    ],
  },
  {
    familyId: "muse-glimmer-1.5-30b",
    label: "Meta Muse-Glimmer 1.5 30B",
    description: "Dense multimodal reasoning model with DFlash-2 on Strata (fast at --parallel 1; multi-slot KV cache experimental)",
    nativeContextTokens: 1024 * K,
    cheapKv: true,
    minimumMemoryGb: 24,
    capabilities: ["tools", "vision"],
    variants: [{ engine: "strata", quantization: "GSQ-RCO IQ3_XXS", model: "muse-glimmer-1.5-30b", minimumMemoryGb: 24 }],
  },
  {
    familyId: "deepseek-v4.1-flash",
    label: "DeepSeek-V4.1-Flash",
    description: "Large MoE with Engram table and DSpark-3 drafting streamed from VRAM and RAM on Strata",
    nativeContextTokens: 256 * K,
    cheapKv: true,
    minimumMemoryGb: 48,
    capabilities: ["tools", "vision"],
    variants: [{ engine: "strata", quantization: "GSQ-RCO IQ1_S", model: "deepseek-v4.1-flash", minimumMemoryGb: 48 }],
  },
  {
    familyId: "nemochonk-nano-95b",
    label: "Mistral 5 NemoChonk Nano",
    description: "95B-A7B MoE with DMTP-5 drafting streamed across GPU, RAM and SSD on Strata",
    nativeContextTokens: 1024 * K,
    cheapKv: true,
    minimumMemoryGb: 40,
    capabilities: ["tools", "vision"],
    variants: [{ engine: "strata", quantization: "Strata pack", model: "nemochonk-nano-95b", minimumMemoryGb: 40 }],
  },
  {
    familyId: "qwen3.8-flash-next",
    label: "Qwen3.8-Flash-Next",
    description: "Large mixture-of-experts that Strata spreads over graphics memory, RAM and disk",
    nativeContextTokens: 256 * K,
    cheapKv: false,
    minimumMemoryGb: 38,
    capabilities: ["tools"],
    variants: [{ engine: "strata", quantization: "Q2_0", model: "qwen", minimumMemoryGb: 38 }],
  },
  {
    familyId: "ling-3.2-air",
    label: "Ling-3.2-Air",
    description: "Mixture-of-experts with linear attention; Strata streams its experts from disk",
    nativeContextTokens: 256 * K,
    cheapKv: true,
    minimumMemoryGb: 16,
    capabilities: ["tools", "vision"],
    variants: [{ engine: "strata", quantization: "SQ-96", model: "ling-3.2-air" }],
  },
  {
    familyId: "qwen3.8-27b",
    label: "Qwen3.8 27B",
    description: "Dense all-round agent model; sees images",
    nativeContextTokens: 256 * K,
    cheapKv: false,
    minimumMemoryGb: 32,
    capabilities: ["tools", "vision"],
    variants: [
      // Dense: the engine keeps every layer on the GPU and picks the window that fits.
      // On a 24 GB card that is about 128K with a q4_0 cache: 99 tok/s, 37 at 111K in context, 49 on a cached turn.
      { engine: "avatar-llama", quantization: "UD-Q4_K_M", model: "Qwen3.8-27B-UD-Q4_K_M", minEngine: "b12969",
        downloadBytes: 16_564_259_744 + 931_146_432,
        serve: {
          files: [
            file("unsloth/Qwen3.8-27B-GGUF", "Qwen3.8-27B-UD-Q4_K_M.gguf", "1bce504dfecd84153666928a41d8a66706f0158d3a317bc5196b72819d7dc529"),
            projector("unsloth/Qwen3.8-27B-GGUF", "mmproj-BF16.gguf", "83ee4f4f205fa514161778c41df1ea14144faa0f713510893b63c2395f5c2d53", "Qwen3.8-27B-UD-Q4_K_M"),
          ],
          file: "Qwen3.8-27B-UD-Q4_K_M.gguf", window: 128 * K, fitWindow: true, spec: "mtp", draftMax: 2,
          mmproj: "mmproj-Qwen3.8-27B-UD-Q4_K_M.gguf", sampling: QWEN_SAMPLING,
        } },
      { engine: "llamacpp", quantization: "UD-Q4_K_M", model: "Qwen3.8-27B-UD-Q4_K_M", hermesCatalogId: "qwen3.8-27b", downloadBytes: 16_564_259_744 },
      { engine: "ollama", quantization: "27b", model: "qwen3.8:27b" },
    ],
  },
  {
    familyId: "qwen3.6-35b-a3b",
    label: "Qwen3.6 35B-A3B",
    description: "Mixture-of-experts with about 3B active parameters",
    nativeContextTokens: 256 * K,
    cheapKv: true,
    minimumMemoryGb: 32,
    capabilities: ["tools", "vision"],
    variants: [
      // At 256K the engine keeps attention and as many experts as fit on the GPU:
      // 115 tok/s, 49 at 211K in context and 65 on a cached turn, against 49, 35 and 43 with every expert on the CPU.
      { engine: "avatar-llama", quantization: "UD-Q4_K_M", model: "Qwen3.6-35B-A3B-UD-Q4_K_M", minEngine: "b12969",
        downloadBytes: 22_663_387_424 + 902_822_528,
        serve: {
          files: [
            file("unsloth/Qwen3.6-35B-A3B-MTP-GGUF", "Qwen3.6-35B-A3B-UD-Q4_K_M.gguf", "0b21525e972670ed59e1812e170b27c26355381f0656ecc4e25617ece7dac58b"),
            projector("unsloth/Qwen3.6-35B-A3B-MTP-GGUF", "mmproj-BF16.gguf", "da63cb47a76763c712393f8a017070188a304fa39f8aeea6edc629ed7b975cfa", "Qwen3.6-35B-A3B-UD-Q4_K_M"),
          ],
          file: "Qwen3.6-35B-A3B-UD-Q4_K_M.gguf", window: 256 * K, spec: "mtp", draftMax: 2,
          mmproj: "mmproj-Qwen3.6-35B-A3B-UD-Q4_K_M.gguf", sampling: QWEN_SAMPLING,
        } },
      { engine: "llamacpp", quantization: "UD-Q4_K_M", model: "Qwen3.6-35B-A3B-UD-Q4_K_M", hermesCatalogId: "qwen3.6-35b-a3b", downloadBytes: 22_663_387_424 },
      { engine: "ollama", quantization: "35b-a3b", model: "qwen3.6:35b-a3b" },
    ],
  },
  {
    familyId: "ternary-bonsai-2.5-27b",
    label: "Ternary Bonsai 2.5 27B",
    description: "Qwen3.8 27B in ternary weights with an MTP head; 27B quality in 6–8 GB",
    nativeContextTokens: 256 * K,
    cheapKv: false,
    minimumMemoryGb: 16,
    capabilities: ["tools"],
    variants: [
      // 7.9 GB of weights leave room for the full 256K window on a 24 GB card: 155 tok/s, 29 at 210K in context.
      { engine: "avatar-llama", quantization: "Q2_0-mtp", model: "Ternary-Bonsai-2.5-27B-Q2_0-mtp", minEngine: "b12969",
        downloadBytes: 7_912_178_944,
        serve: {
          files: [file("prism-ml/Ternary-Bonsai-2.5-27B-GGUF", "Ternary-Bonsai-2.5-27B-Q2_0-mtp.gguf", "b0f83de8481c3200c529aef5fb495dbfedf2a4a3f017f7a3ea0a69c67be1d306")],
          file: "Ternary-Bonsai-2.5-27B-Q2_0-mtp.gguf", window: 256 * K, fitWindow: true, spec: "mtp", draftMax: 2, sampling: QWEN_SAMPLING,
        } },
      { engine: "llamacpp", quantization: "PTQ1_0-mtp", model: "Ternary-Bonsai-2.5-27B-PTQ1_0-mtp", engineBuild: "prismml",
        files: hf("prism-ml/Ternary-Bonsai-2.5-27B-GGUF", "Ternary-Bonsai-2.5-27B-PTQ1_0-mtp.gguf"), downloadBytes: 6_232_818_944 },
      { engine: "llamacpp", quantization: "Q2_0-mtp", model: "Ternary-Bonsai-2.5-27B-Q2_0-mtp", minEngine: "b11556",
        files: hf("prism-ml/Ternary-Bonsai-2.5-27B-GGUF", "Ternary-Bonsai-2.5-27B-Q2_0-mtp.gguf"), downloadBytes: 7_912_178_944 },
      { engine: "ollama", quantization: "Q2_0", model: "hf.co/prism-ml/Ternary-Bonsai-2.5-27B-GGUF:Q2_0", minEngine: "0.40.19",
        downloadBytes: 10_000_000_000, verifyOnSetup: true },
    ],
  },
  {
    familyId: "inkling-2-mini",
    label: "Inkling 2 Mini",
    description: "Looped mixture-of-experts with a long native window; sees images",
    nativeContextTokens: 1024 * K,
    cheapKv: false,
    minimumMemoryGb: 32,
    capabilities: ["tools", "vision"],
    variants: [
      // Its cache is costly, so 144K keeps more experts on the GPU: 73 tok/s and 57 at 122K in context,
      // against 14 with every expert on the CPU (54 and 41 at 256K).
      { engine: "avatar-llama", quantization: "IQ4_NL", model: "Inkling-2-Mini-IQ4_NL", minEngine: "b12969",
        downloadBytes: 17_627_940_768 + 345_910_944,
        serve: {
          files: [
            file("ggml-org/Inkling-2-Mini-GGUF", "Inkling-2-Mini-IQ4_NL.gguf", "cbdf3fa9dc50a4124977980f37da4f1fa764b0cfe800d275cd43d26ce2a81af4"),
            projector("ggml-org/Inkling-2-Mini-GGUF", "mmproj-Inkling-2-Mini-Q8_0.gguf", "233287272ec5ac39b4168677aba54a4c024f202410f5629fac1830e1059f8abb", "Inkling-2-Mini-IQ4_NL"),
          ],
          file: "Inkling-2-Mini-IQ4_NL.gguf", window: 144 * K,
          mmproj: "mmproj-Inkling-2-Mini-IQ4_NL.gguf",
        } },
      { engine: "llamacpp", quantization: "IQ4_NL", model: "Inkling-2-Mini-IQ4_NL",
        files: hf("ggml-org/Inkling-2-Mini-GGUF", "Inkling-2-Mini-IQ4_NL.gguf"), downloadBytes: 17_627_940_768 },
      { engine: "llamacpp", quantization: "UD-Q4_K_XL", model: "Inkling-2-Mini-UD-Q4_K_XL",
        files: hf("unsloth/Inkling-2-Mini-GGUF", "Inkling-2-Mini-UD-Q4_K_XL.gguf"), downloadBytes: 17_629_760_736 },
      { engine: "ollama", quantization: "IQ4_NL", model: "hf.co/ggml-org/Inkling-2-Mini-GGUF:IQ4_NL", minEngine: "0.40.19",
        downloadBytes: 19_000_000_000, verifyOnSetup: true },
      { engine: "strata", quantization: "Strata pack", model: "inkling-2-mini" },
    ],
  },
  {
    familyId: "gemma-4-12b",
    label: "Gemma 4 12B",
    description: "Google's 12B; the QAT build keeps Q4_0 close to full quality",
    nativeContextTokens: 256 * K,
    cheapKv: false,
    minimumMemoryGb: 16,
    capabilities: ["tools", "vision"],
    variants: [
      // Sliding-window attention keeps the cache small: the full 256K window in 13 GB, 83 tok/s, 46 at 175K in context.
      { engine: "avatar-llama", quantization: "QAT Q4_0", model: "gemma-4-12b-it-qat-q4_0", minEngine: "b12969",
        downloadBytes: 6_975_879_296 + 175_115_616,
        serve: {
          files: [
            file("google/gemma-4-12B-it-qat-q4_0-gguf", "gemma-4-12b-it-qat-q4_0.gguf", "93567e57a8fe10b23569b9d9ec38cd005deedf71e29477c421a4b83f418a538b"),
            projector("google/gemma-4-12B-it-qat-q4_0-gguf", "mmproj-gemma-4-12b-it-qat-q4_0.gguf", "cb018338a7538a9814d994bfe54644c71eb7ed54e31eae2f721e45fd3c260da7", "gemma-4-12b-it-qat-q4_0"),
          ],
          file: "gemma-4-12b-it-qat-q4_0.gguf", window: 256 * K, fitWindow: true,
          mmproj: "mmproj-gemma-4-12b-it-qat-q4_0.gguf", sampling: GEMMA_SAMPLING,
        } },
      { engine: "llamacpp", quantization: "QAT Q4_0", model: "gemma-4-12b-it-qat-q4_0",
        files: hf("google/gemma-4-12B-it-qat-q4_0-gguf", "gemma-4-12b-it-qat-q4_0.gguf"), downloadBytes: 6_975_879_296 },
      { engine: "llamacpp", quantization: "UD-Q4_K_XL", model: "gemma-4-12b-it-UD-Q4_K_XL",
        files: hf("unsloth/gemma-4-12b-it-GGUF", "gemma-4-12b-it-UD-Q4_K_XL.gguf"), downloadBytes: 7_366_423_360 },
      { engine: "ollama", quantization: "12b-it-qat", model: "gemma4:12b-it-qat" },
    ],
  },
  {
    familyId: "gemma-4-e4b",
    label: "Gemma 4 E4B",
    description: "Small Gemma 4 with per-layer embeddings that stay on the CPU",
    nativeContextTokens: 128 * K,
    cheapKv: false,
    minimumMemoryGb: 16,
    capabilities: ["tools", "vision"],
    variants: [
      // 147 tok/s, 67 at 88K in context, its whole 128K window in 7 GB.
      { engine: "avatar-llama", quantization: "Q4_K_M", model: "gemma-4-E4B-it-Q4_K_M", minEngine: "b12969",
        downloadBytes: 4_977_171_584 + 991_552_320,
        serve: {
          files: [
            file("unsloth/gemma-4-E4B-it-GGUF", "gemma-4-E4B-it-Q4_K_M.gguf", "85a896a047553e842f25297ee5b031d64ff30147d9c4af17b1e4b394cd1fab87"),
            projector("unsloth/gemma-4-E4B-it-GGUF", "mmproj-BF16.gguf", "ee01cba03fd9c71ea2ea722225d24a84f72e7197714367e550ef705ef8851bc6", "gemma-4-E4B-it-Q4_K_M"),
          ],
          file: "gemma-4-E4B-it-Q4_K_M.gguf", window: 128 * K, fitWindow: true,
          mmproj: "mmproj-gemma-4-E4B-it-Q4_K_M.gguf", sampling: GEMMA_SAMPLING,
        } },
      { engine: "llamacpp", quantization: "Q4_K_M", model: "gemma-4-E4B-it-Q4_K_M",
        files: hf("unsloth/gemma-4-E4B-it-GGUF", "gemma-4-E4B-it-Q4_K_M.gguf"), downloadBytes: 4_977_171_584 },
      { engine: "ollama", quantization: "e4b", model: "gemma4:e4b" },
    ],
  },
  {
    familyId: "nemotron-3.5-bolt-74b",
    label: "Nemotron 3.5 Bolt 74B",
    description: "NVIDIA's 74B-A9B mixture-of-experts in a 24 GB 2-bit build; sees images",
    nativeContextTokens: 256 * K,
    cheapKv: true,
    minimumMemoryGb: 32,
    capabilities: ["tools", "vision"],
    variants: [
      // At 256K fit keeps attention and as many experts as fit on the GPU: 75 tok/s and 53 at 220K in context,
      // against 36 and 31 with every expert on the CPU. Its draft model loses most drafts at depth, so none runs.
      { engine: "avatar-llama", quantization: "IQ2", model: "NVIDIA-Nemotron-3.5-Bolt-74B-A9B-24GB", minEngine: "b12969",
        downloadBytes: 22_018_326_528 + 1_733_692_736,
        serve: {
          files: [
            file("nvidia/NVIDIA-Nemotron-3.5-Bolt-74B-A9B-24GB-GGUF", "NVIDIA-Nemotron-3.5-Bolt-74B-A9B-24GB.gguf", "91d63363e782c8a3d5f4be42816eba8e0d42dd2530bd07a7d0d2dc440599af75"),
            projector("nvidia/NVIDIA-Nemotron-3.5-Bolt-74B-A9B-24GB-GGUF", "mmproj-NVIDIA-Nemotron-3.5-Bolt-74B-A9B-24GB.gguf",
              "0ee891eadc7bf0cae6289b249c74eb1ef420534351f6ef8b64d49f0ca6a926b0", "NVIDIA-Nemotron-3.5-Bolt-74B-A9B-24GB"),
          ],
          file: "NVIDIA-Nemotron-3.5-Bolt-74B-A9B-24GB.gguf", window: 256 * K,
          mmproj: "mmproj-NVIDIA-Nemotron-3.5-Bolt-74B-A9B-24GB.gguf",
        } },
      { engine: "llamacpp", quantization: "IQ2", model: "NVIDIA-Nemotron-3.5-Bolt-74B-A9B-24GB", hermesCatalogId: "nemotron-3.5-bolt-74b-a9b",
        minEngine: "b11671", downloadBytes: 22_018_326_528 },
    ],
  },
  {
    familyId: "nemotron-3.5-bolt-e4b",
    label: "Nemotron 3.5 Bolt E4B",
    description: "NVIDIA's small Bolt model; sees images",
    nativeContextTokens: 128 * K,
    cheapKv: false,
    minimumMemoryGb: 16,
    capabilities: ["tools", "vision"],
    variants: [
      // 134 tok/s, 64 at 88K in context, its whole 128K window in 8 GB.
      { engine: "avatar-llama", quantization: "UD-Q4_K_XL", model: "NVIDIA-Nemotron-3.5-Bolt-E4B-UD-Q4_K_XL", minEngine: "b12969",
        downloadBytes: 5_060_482_240 + 991_553_216,
        serve: {
          files: [
            file("unsloth/NVIDIA-Nemotron-3.5-Bolt-E4B-GGUF", "NVIDIA-Nemotron-3.5-Bolt-E4B-UD-Q4_K_XL.gguf", "84ff34f5834b929043f5ae74799e8d562d4056998f6a5923ceb44831e8ad84d6"),
            projector("unsloth/NVIDIA-Nemotron-3.5-Bolt-E4B-GGUF", "mmproj-BF16.gguf", "da892cb91545599c7d27a1b9b655e176fe3dcbc5362a8638b847b9c12faa038f", "NVIDIA-Nemotron-3.5-Bolt-E4B-UD-Q4_K_XL"),
          ],
          file: "NVIDIA-Nemotron-3.5-Bolt-E4B-UD-Q4_K_XL.gguf", window: 128 * K, fitWindow: true,
          mmproj: "mmproj-NVIDIA-Nemotron-3.5-Bolt-E4B-UD-Q4_K_XL.gguf",
        } },
      { engine: "llamacpp", quantization: "UD-Q4_K_XL", model: "NVIDIA-Nemotron-3.5-Bolt-E4B-UD-Q4_K_XL",
        files: hf("unsloth/NVIDIA-Nemotron-3.5-Bolt-E4B-GGUF", "NVIDIA-Nemotron-3.5-Bolt-E4B-UD-Q4_K_XL.gguf"), downloadBytes: 5_060_482_240 },
      { engine: "ollama", quantization: "Q4_K_M", model: "hf.co/nvidia/NVIDIA-Nemotron-3.5-Bolt-E4B-4GB:Q4_K_M" },
    ],
  },
  {
    familyId: "qwen3.5-4b",
    label: "Qwen3.5 4B",
    description: "Small, fast model for 8–16 GB computers",
    nativeContextTokens: 256 * K,
    cheapKv: false,
    minimumMemoryGb: 8,
    capabilities: ["tools", "vision"],
    variants: [
      // Its whole 256K window stays on a 24 GB GPU in 11 GB: 187 tok/s, 88 at 212K in context.
      { engine: "avatar-llama", quantization: "Q4_K_M", model: "Qwen3.5-4B-Q4_K_M", minEngine: "b12969",
        downloadBytes: 2_740_937_888 + 675_569_344,
        serve: {
          files: [
            file("unsloth/Qwen3.5-4B-GGUF", "Qwen3.5-4B-Q4_K_M.gguf", "00fe7986ff5f6b463e62455821146049db6f9313603938a70800d1fb69ef11a4"),
            projector("unsloth/Qwen3.5-4B-GGUF", "mmproj-BF16.gguf", "302b92d565080b9cc0281186979ae75a7429ec23d14f6f7607a035539b21f3a6", "Qwen3.5-4B-Q4_K_M"),
          ],
          file: "Qwen3.5-4B-Q4_K_M.gguf", window: 256 * K, fitWindow: true,
          mmproj: "mmproj-Qwen3.5-4B-Q4_K_M.gguf", sampling: QWEN_SAMPLING,
        } },
      { engine: "llamacpp", quantization: "Q4_K_M", model: "Qwen3.5-4B-Q4_K_M",
        files: hf("unsloth/Qwen3.5-4B-GGUF", "Qwen3.5-4B-Q4_K_M.gguf"), downloadBytes: 2_740_937_888 },
      { engine: "ollama", quantization: "4b", model: "qwen3.5:4b" },
    ],
  },
  {
    // First-run setup and Hermes' auxiliary vision default use this tag.
    familyId: "qwen3.5-0.8b",
    label: "Qwen3.5 0.8B",
    description: "Starter and image-description model; may miss tool calls",
    nativeContextTokens: 256 * K,
    cheapKv: false,
    minimumMemoryGb: 4,
    capabilities: ["vision"],
    variants: [{ engine: "ollama", quantization: "0.8b", model: "qwen3.5:0.8b" }],
  },
];

/** The curated family and variant an engine model id belongs to. */
export function curatedVariant(engine: string, model: string): { family: CuratedFamily; variant: CuratedVariant } | undefined {
  for (const family of CURATED_MODEL_FAMILIES) {
    const variant = family.variants.find((item) => item.engine === engine && item.model === model);
    if (variant) return { family, variant };
  }
  return undefined;
}

/** The largest window offered by default: Hermes' 144K ladder target, or 256K where KV is cheap. */
export function offeredContextTokens(family: Pick<CuratedFamily, "nativeContextTokens" | "cheapKv">): number {
  return Math.min(family.nativeContextTokens, family.cheapKv ? CHEAP_KV_CONTEXT_TOKENS : LADDER_TARGET_TOKENS);
}

/** Compares `b11370`-style llama.cpp builds or dotted versions such as `0.40.19`. */
export function compareEngineVersions(left: string, right: string): number {
  const parts = (value: string) => value.replace(/^b/iu, "").split(".").map((part) => Number.parseInt(part, 10) || 0);
  const a = parts(left);
  const b = parts(right);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

/** Why the engine cannot serve the variant, or undefined. An unknown engine version is not blocked. */
export function engineGate(variant: CuratedVariant, engineVersion: string | undefined): Pick<ModelVariant, "status" | "reason"> | undefined {
  if (variant.engineBuild === "prismml") {
    return { status: "unsupported", reason: "Needs PrismML's llama.cpp build; stock llama.cpp runs the Q2_0 file." };
  }
  if (variant.minEngine && engineVersion && compareEngineVersions(engineVersion, variant.minEngine) < 0) {
    return { status: "needs-engine-update", reason: `Update the engine to ${variant.minEngine} or newer to run this model.` };
  }
  return undefined;
}

/**
 * Regroups an engine snapshot into the curated families first, then whatever
 * else the engine reports. Every curated variant appears: installed or in
 * progress as the engine reports it, otherwise available, or gated as
 * `needs-engine-update` / `unsupported` with a reason rather than omitted.
 */
export function curateEngineSnapshot(snapshot: EngineSnapshot): EngineSnapshot {
  const reported = new Map<string, ModelVariant>();
  const catalogRows = new Map<string, ModelVariant>();
  for (const family of snapshot.families) {
    for (const variant of family.variants) reported.set(variant.model, variant);
    if (snapshot.engineId === "llamacpp" && family.variants.length === 1) catalogRows.set(family.familyId, family.variants[0]!);
  }
  const consumed = new Set<ModelVariant>();
  const curated: ModelFamily[] = [];
  for (const family of CURATED_MODEL_FAMILIES) {
    const offered = offeredContextTokens(family);
    const variants = family.variants.filter((item) => item.engine === snapshot.engineId).map((item): ModelVariant => {
      const found = (item.hermesCatalogId ? catalogRows.get(item.hermesCatalogId) : undefined) ?? reported.get(item.model);
      if (found) consumed.add(found);
      // Hermes downloads a catalog row by its family id when the row is missing from this read.
      const id = item.hermesCatalogId ?? item.model;
      const base: ModelVariant = found ?? { variantId: id, model: id, status: "available" };
      const gate = base.status === "available" || base.status === "too-big" ? engineGate(item, snapshot.engineVersion) : undefined;
      return {
        ...base,
        quantization: base.quantization ?? item.quantization,
        ...(base.installedBytes === undefined && base.downloadBytes === undefined && item.downloadBytes ? { downloadBytes: item.downloadBytes } : {}),
        maxContextTokens: Math.min(base.maxContextTokens ?? family.nativeContextTokens, offered),
        ...(base.contextTokens ? { contextTokens: Math.min(base.contextTokens, offered) } : {}),
        ...gate,
      };
    });
    if (!variants.length) continue;
    curated.push({
      familyId: family.familyId,
      label: family.label,
      description: family.description,
      ...(family.capabilities ? { capabilities: [...family.capabilities] } : {}),
      curated: true,
      variants,
    });
  }
  const rest = snapshot.families
    .map((family) => ({ ...family, curated: false, variants: family.variants.filter((variant) => !consumed.has(variant)) }))
    .filter((family) => family.variants.length > 0);
  return { ...snapshot, families: [...curated, ...rest].slice(0, 128) };
}

/** Curated Ollama tags, for pickers and setup. */
export function curatedOllamaModels(): Array<{ id: string; label: string; minimumMemoryGb: number; downloadBytes?: number; minimumOllamaVersion?: string; verifyOnSetup?: boolean }> {
  return CURATED_MODEL_FAMILIES.flatMap((family) => family.variants
    .filter((variant) => variant.engine === "ollama")
    .map((variant) => ({
      id: variant.model,
      label: family.label,
      minimumMemoryGb: family.minimumMemoryGb,
      ...(variant.downloadBytes ? { downloadBytes: variant.downloadBytes } : {}),
      ...(variant.minEngine ? { minimumOllamaVersion: variant.minEngine } : {}),
      ...(variant.verifyOnSetup ? { verifyOnSetup: true } : {}),
    })));
}

/** Avatar llama.cpp on this computer, as its status reads it. */
export interface AvatarLlamaState {
  installed: boolean;
  build?: string;
  server: { state: "not-installed" | "stopped" | "starting" | "ready"; model?: string; contextTokens?: number };
  models: ReadonlyArray<{ model: string; bytes: number }>;
}

/**
 * The Avatar llama.cpp card's snapshot: every curated family with an
 * `avatar-llama` build, downloaded ones installed and the served one carrying
 * its window, plus downloaded models the catalog no longer lists.
 */
export function avatarLlamaEngineSnapshot(state: AvatarLlamaState): EngineSnapshot {
  const served = state.server.state === "ready" ? state.server.model : undefined;
  const bytes = new Map(state.models.map((item) => [item.model, item.bytes]));
  const families: ModelFamily[] = [];
  for (const family of CURATED_MODEL_FAMILIES) {
    const variants = family.variants.filter((item) => item.engine === "avatar-llama" && item.serve).map((item): ModelVariant => {
      const installedBytes = bytes.get(item.model);
      bytes.delete(item.model);
      return {
        variantId: item.model, model: item.model, quantization: item.quantization,
        status: installedBytes === undefined ? "available" : "installed",
        maxContextTokens: item.serve!.window,
        ...(item.downloadBytes ? { downloadBytes: item.downloadBytes } : {}),
        ...(installedBytes !== undefined ? { installedBytes } : {}),
        ...(item.model === served && state.server.contextTokens ? { placement: { grantedContextTokens: state.server.contextTokens } } : {}),
      };
    });
    if (variants.length) {
      families.push({ familyId: family.familyId, label: family.label, description: family.description,
        ...(family.capabilities ? { capabilities: [...family.capabilities] } : {}), curated: true, variants });
    }
  }
  for (const [model, installedBytes] of bytes) {
    families.push({ familyId: `avatar-llama-${model}`.slice(0, 120), label: model, curated: false,
      variants: [{ variantId: model, model, status: "installed", installedBytes }] });
  }
  return {
    version: 1, engineId: "avatar-llama", connectionId: "avatar-llama", label: "Avatar llama.cpp",
    state: state.installed ? state.server.state : "not-installed", families,
    ...(state.build ? { engineVersion: state.build } : {}),
  };
}

/** A Strata server on a device, as Hermes' `strata_status` reads it. */
export interface StrataServer {
  state: "ready" | "starting" | "not-installed";
  /** Strata's `--family` name of the served model. */
  family?: string;
  /** The model id Strata serves, which a Hermes reference names. */
  model?: string;
  contextTokens?: number;
  vision?: boolean;
  engineVersion?: string;
  parallel?: number;
  qualified?: boolean;
  reason?: string;
}

/** A user-brought plug-and-play local OpenAI-compatible engine registered with Hermes. */
export interface CustomLocalEngineServer {
  id: string;
  name: string;
  kind: string;
  endpoint: string;
  state: "ready" | "starting" | "stopped";
  models: readonly string[];
  contextTokens?: number;
  supportsVision?: boolean;
  engineVersion?: string;
  meetsHermes64k?: boolean | null;
}

/** Built-in quick presets for adding a local OpenAI-compatible engine (BYOE). */
export const LOCAL_ENGINE_PRESET_DEFAULTS = [
  { kind: "qwengine", name: "qwengine", defaultUrl: "http://127.0.0.1:8000/v1", description: "Blackwell / Linux high-speed engine" },
  { kind: "lmstudio", name: "LM Studio", defaultUrl: "http://127.0.0.1:1234/v1", description: "LM Studio local server" },
  { kind: "vllm", name: "vLLM", defaultUrl: "http://127.0.0.1:8000/v1", description: "vLLM OpenAI-compatible server" },
  { kind: "sglang", name: "SGLang", defaultUrl: "http://127.0.0.1:30000/v1", description: "SGLang OpenAI-compatible server" },
  { kind: "llamacpp", name: "Custom llama.cpp", defaultUrl: "http://127.0.0.1:8080/v1", description: "Self-hosted llama-server / ik_llama.cpp" },
  { kind: "ollama", name: "External Ollama", defaultUrl: "http://127.0.0.1:11434/v1", description: "Ollama on a custom port or LAN host" },
  { kind: "strata", name: "Strata (custom port)", defaultUrl: "http://127.0.0.1:8080/v1", description: "Strata running on a custom port or with an API key" },
  { kind: "mlx", name: "MLX-LM", defaultUrl: "http://127.0.0.1:8080/v1", description: "Apple Silicon mlx_lm.server" },
  { kind: "custom", name: "Custom OpenAI-compatible", defaultUrl: "http://127.0.0.1:8080/v1", description: "Any local OpenAI-compatible /v1 server" },
] as const;

/** Projects a user-registered plug-and-play local engine into an EngineSnapshot card. */
export function customLocalEngineSnapshot(engine: CustomLocalEngineServer): EngineSnapshot {
  const capabilities = ["tools", ...(engine.supportsVision ? ["vision"] : [])];
  const families: ModelFamily[] = engine.models.slice(0, 128).map((model) => ({
    familyId: `${engine.id}-${model}`.slice(0, 160),
    label: model,
    curated: false,
    capabilities,
    variants: [{
      variantId: model,
      model,
      status: "installed",
      ...(engine.contextTokens ? { contextTokens: engine.contextTokens, placement: { grantedContextTokens: engine.contextTokens } } : {}),
      ...(engine.meetsHermes64k === false
        ? { reason: `Served context (${Math.round((engine.contextTokens ?? 0) / 1024)}K) is below Hermes' 64K minimum.` }
        : {}),
    }],
  }));
  return {
    version: 1,
    engineId: engine.id.slice(0, 40),
    connectionId: engine.id.slice(0, 80),
    label: engine.name.slice(0, 160),
    state: engine.state,
    ...(engine.engineVersion ? { engineVersion: engine.engineVersion.slice(0, 64) } : {}),
    families,
  };
}

/** Why Strata cannot run a family on this hardware, or undefined. */
function strataGate(variant: CuratedVariant, hardware: LocalHardware | undefined): string | undefined {
  if (!hardware) return undefined;
  if (hardware.memoryKind === "host") return "Strata needs a supported graphics card or Apple silicon.";
  const gpu = hardware.memoryKind === "dedicated" ? hardware.gpuMemoryBytes ?? 0 : 0;
  if (variant.minimumGpuGb && gib(gpu) < variant.minimumGpuGb) return `Needs a graphics card with at least ${variant.minimumGpuGb} GB.`;
  const total = gib(hardware.totalMemoryBytes + gpu);
  return variant.minimumMemoryGb && total < variant.minimumMemoryGb
    ? `Needs about ${variant.minimumMemoryGb} GB of memory and graphics memory together; this device has ${total} GB.` : undefined;
}

/** Strata as Avatar runs it on this computer. */
export interface ManagedStrataState {
  /** This computer can run the package Avatar installs: 64-bit Windows or Linux with an NVIDIA GPU. */
  supported: boolean;
  installed: boolean;
  version?: string;
  server: { state: "not-installed" | "stopped" | "starting" | "ready"; model?: string; contextTokens?: number };
  models: ReadonlyArray<{ model: string; bytes: number }>;
}

/** The build Avatar runs with Strata for `model`, or undefined. */
export function strataBuild(model: string): StrataBuild | undefined {
  return CURATED_MODEL_FAMILIES.flatMap((family) => family.variants)
    .find((item) => item.engine === "strata" && item.model === model)?.strata;
}

/**
 * The Strata card's snapshot. `server` is the server Hermes reached: the one
 * Avatar runs or the user's own. `managed` adds what Avatar has prepared. A
 * family only the user's own Strata can fetch stays `available`, and one this
 * device cannot run is `unsupported`.
 */
export function strataEngineSnapshot(server: StrataServer, hardware?: LocalHardware, managed?: ManagedStrataState): EngineSnapshot {
  const served = server.state === "not-installed" ? undefined : server.family;
  const bytes = new Map(managed?.models.map((item) => [item.model, item.bytes]));
  const window = server.contextTokens ? { contextTokens: server.contextTokens, placement: { grantedContextTokens: server.contextTokens } } : {};
  const families: ModelFamily[] = [];
  let listed = false;
  for (const family of CURATED_MODEL_FAMILIES) {
    const offered = offeredContextTokens(family);
    const items = family.variants.filter((item) => item.engine === "strata");
    const variants = items.map((item): ModelVariant => {
      const base = { variantId: item.model, model: item.model, quantization: item.quantization,
        maxContextTokens: item.strata?.window ?? offered, ...(item.downloadBytes ? { downloadBytes: item.downloadBytes } : {}) };
      const installedBytes = bytes.get(item.model);
      const size = installedBytes === undefined ? {} : { installedBytes };
      if (server.model && served && (item.strata ? server.model === item.model : item.model === served)) {
        listed = true;
        return { ...base, model: server.model, status: "installed", ...size, ...window,
          maxContextTokens: Math.max(base.maxContextTokens, server.contextTokens ?? 0) };
      }
      if (installedBytes !== undefined) return { ...base, status: "installed", ...size };
      // A build's limits are for the server Avatar runs; the user's own Strata has smaller builds of the family.
      const reason = strataGate(item.strata && !managed ? { ...item, minimumGpuGb: undefined, minimumMemoryGb: undefined } : item, hardware);
      return { ...base, ...(reason ? { status: "unsupported", reason } : { status: "available" }) };
    });
    // The user's own Strata serves another build of a family Avatar also runs.
    if (server.model && served && !listed && items.some((item) => item.strata?.family === served)) {
      listed = true;
      variants.unshift({ variantId: served, model: server.model, status: "installed", ...window,
        maxContextTokens: Math.max(offered, server.contextTokens ?? 0) });
    }
    if (variants.length) {
      families.push({ familyId: family.familyId, label: family.label, description: family.description,
        ...(family.capabilities ? { capabilities: [...family.capabilities] } : {}), curated: true, variants });
    }
  }
  if (served && server.model && !listed) {
    families.push({ familyId: `strata-${served}`, label: server.model, curated: false,
      variants: [{ variantId: served, model: server.model, status: "installed", ...window }] });
  }
  const version = server.engineVersion ?? (managed?.installed ? managed.version : undefined);
  return {
    version: 1, engineId: "strata", connectionId: "strata", label: "Strata",
    state: server.state === "not-installed" && managed ? managed.server.state : server.state,
    ...(version ? { engineVersion: version } : {}),
    families,
    ...(server.reason ? { reason: server.reason } : {}),
  };
}

/** What a device has for local models. */
export interface LocalHardware {
  /** `dedicated` for a discrete GPU, `unified` for Apple silicon, `host` for CPU only. */
  memoryKind: "dedicated" | "unified" | "host";
  /** GPU memory for `dedicated`; ignored otherwise. */
  gpuMemoryBytes?: number | null;
  /** System RAM, which is also the GPU's memory when unified. */
  totalMemoryBytes: number;
}

export type LocalHardwareTier = "small-unified" | "gpu-12-16" | "gpu-24" | "unified-32-36" | "large-48-64";

/** The family, build and settings Assistant recommends for a device. */
export interface LocalModelDefault {
  tier: LocalHardwareTier;
  /** e.g. `24 GB GPU`. */
  tierLabel: string;
  familyId: string;
  /** The llama.cpp build; on Ollama the family's tag stands in. */
  quantization: string;
  contextTokens: number;
  /** q8_0 by default; q4_0 only when it is the difference between fitting and not. */
  kvCacheType: "q8_0" | "q4_0";
  flashAttention: true;
  /** MTP draft depth; `auto` lets the engine turn it off when it does not pay. */
  draft?: { tokens: number; mode: "auto" };
  /** Tensors kept in system memory: engram / per-layer token embeddings. */
  cpuTensors: readonly string[];
  /** Spill MoE experts (`--n-cpu-moe` / `--moe-cache-mib`) before dropping to a smaller quant. */
  moeOffloadBeforeSmallerQuant: boolean;
}

const GIB = 1024 ** 3;
const ENGRAM_ON_CPU = ["per_layer_token_embd"] as const;

/** Rounds reported memory to the marketed size: a 24 GB card reports about 23.99 GiB. */
const gib = (bytes: number) => Math.round(bytes / GIB);

const qwen4 = (tier: LocalHardwareTier, tierLabel: string, quantization: string, contextTokens: number): LocalModelDefault => ({
  tier, tierLabel, familyId: "qwen4-35b-a3b", quantization, contextTokens, kvCacheType: "q8_0", flashAttention: true,
  draft: { tokens: 2, mode: "auto" }, cpuTensors: ENGRAM_ON_CPU, moeOffloadBeforeSmallerQuant: true,
});

const qwenDense = (
  tier: LocalHardwareTier,
  tierLabel: string,
  familyId: "qwen3.8-27b" | "qwen3.5-4b",
  quantization: string,
  contextTokens = 128 * K,
): LocalModelDefault => ({
  tier, tierLabel, familyId, quantization, contextTokens, kvCacheType: "q8_0", flashAttention: true,
  cpuTensors: [], moeOffloadBeforeSmallerQuant: false,
});

/**
 * The recommended family and settings for a device's memory tier, or undefined
 * when no model leaves the computer usable for other apps. Every pick stays
 * inside the default share of memory (75% of the graphics card, 70% of RAM).
 * Measured with 64K context: Qwen3.5 4B takes 3.9 GB on a graphics card or 6 GB
 * of RAM without one. Qwen4 at 128K takes 8 GB on the card and the rest of its
 * 15 GB in RAM, at 33 tok/s. Pure; the engine still sizes the actual launch.
 * Auto setup always picks Qwen; other families stay available for manual
 * install or Avatar chat self-modification.
 */
export function recommendLocalModel(hardware: LocalHardware): LocalModelDefault | undefined {
  const system = gib(hardware.totalMemoryBytes);
  const gpu = hardware.memoryKind === "dedicated" && hardware.gpuMemoryBytes ? gib(hardware.gpuMemoryBytes) : 0;
  const unified = hardware.memoryKind === "unified" ? system : 0;
  if (gpu >= 48 || unified >= 48) return qwen4("large-48-64", `${gpu || unified} GB ${gpu ? "GPU" : "unified"}`, "UD-Q4_K_XL", 256 * K);
  if (unified >= 32) return qwen4("unified-32-36", `${unified} GB unified`, "UD-IQ4_XS", 128 * K);
  if (gpu >= 20) return qwen4("gpu-24", `${gpu} GB GPU`, "UD-IQ4_XS", 128 * K);
  // Qwen3.8 27B would fill a 16 GB card. Qwen4 keeps the experts that do not fit in RAM instead.
  if (gpu >= 12) {
    return system >= 32 ? qwen4("gpu-12-16", `${gpu} GB GPU`, "UD-IQ4_XS", 128 * K)
      : qwenDense("gpu-12-16", `${gpu} GB GPU`, "qwen3.5-4b", "Q4_K_M");
  }
  if (gpu >= 6 && system >= 8) return qwenDense("small-unified", `${gpu} GB GPU`, "qwen3.5-4b", "Q4_K_M");
  if (system < 12) return undefined;
  return qwenDense(
    "small-unified",
    `${system} GB ${hardware.memoryKind === "unified" ? "unified" : "memory"}`,
    "qwen3.5-4b",
    "Q4_K_M",
    sharedMemoryWindow(system),
  );
}

/** The context window that leaves RAM for other apps when the model has no graphics card of its own. */
const sharedMemoryWindow = (systemGb: number) => (systemGb < 24 ? 64 : 128) * K;

/** Typical GPU footprint once Hermes places the model (routing / Auto set up). */
const AUTO_SETUP_NEED_BYTES: Record<string, number> = {
  "qwen4-35b-a3b": 4 * GIB,
  "qwen3.5-4b": 3.5 * GIB,
};

/** One model Auto set up installs: the powerful primary or a smaller memory backup. */
export interface AutoSetupStep {
  role: "primary" | "backup";
  familyId: string;
  label: string;
  engine: "strata" | "avatar-llama" | "llamacpp" | "ollama";
  model: string;
  quantization: string;
  contextTokens: number;
  needBytes: number;
  downloadBytes?: number;
}

/** Qwen-only install ladder for a device: primary first, then smaller backups. */
export interface QwenAutoSetupPlan {
  recommendation: LocalModelDefault;
  steps: readonly AutoSetupStep[];
}

function autoSetupStep(
  role: AutoSetupStep["role"],
  familyId: string,
  quantization: string,
  contextTokens: number,
  preferAvatar = false,
): AutoSetupStep | undefined {
  const family = CURATED_MODEL_FAMILIES.find((item) => item.familyId === familyId);
  const variant = (preferAvatar ? family?.variants.find((item) => item.engine === "avatar-llama" && item.serve) : undefined)
    ?? family?.variants.find((item) => item.engine === "llamacpp" && item.quantization === quantization)
    ?? family?.variants.find((item) => item.engine === "llamacpp")
    ?? family?.variants.find((item) => item.engine === "ollama");
  if (!family || !variant || (variant.engine !== "avatar-llama" && variant.engine !== "llamacpp" && variant.engine !== "ollama")) return undefined;
  return {
    role,
    familyId,
    label: family.label,
    engine: variant.engine,
    model: variant.model,
    quantization: variant.quantization,
    // Avatar catalog windows are per-build; hardware-tier defaults overlay them at serve time.
    contextTokens: preferAvatar && variant.engine === "avatar-llama" ? contextTokens : (variant.serve?.window ?? contextTokens),
    needBytes: AUTO_SETUP_NEED_BYTES[familyId] ?? variant.downloadBytes ?? 4 * GIB,
    ...(variant.downloadBytes ? { downloadBytes: variant.downloadBytes } : {}),
  };
}

/** The best build Avatar's Strata runs on this hardware, as a primary step, or undefined. */
function strataSetupStep(hardware: LocalHardware): AutoSetupStep | undefined {
  if (hardware.memoryKind !== "dedicated") return undefined;
  for (const family of CURATED_MODEL_FAMILIES) {
    const variant = family.variants.find((item) => item.engine === "strata" && item.strata && !strataGate(item, hardware));
    if (variant) {
      return { role: "primary", familyId: family.familyId, label: family.label, engine: "strata", model: variant.model,
        quantization: variant.quantization, contextTokens: variant.strata!.window, needBytes: AUTO_SETUP_NEED_BYTES[family.familyId] ?? 4 * GIB,
        ...(variant.downloadBytes ? { downloadBytes: variant.downloadBytes } : {}) };
    }
  }
  return undefined;
}

/**
 * Best available Qwen primary plus Qwen3.5 4B for when other apps need the memory.
 * Non-Qwen families are never included; install those via chat self-modification.
 * On this computer in the desktop app, Strata serves the primary where it runs
 * (`strata`), and Avatar llama.cpp serves the backups and every step elsewhere.
 * Other computers keep Hermes built-in / Ollama.
 */
export function planQwenAutoSetup(hardware: LocalHardware, options: { avatarLlama?: boolean; strata?: boolean } = {}): QwenAutoSetupPlan | undefined {
  const tier = recommendLocalModel(hardware);
  if (!tier) return undefined;
  const preferAvatar = options.avatarLlama === true;
  const strata = options.strata ? strataSetupStep(hardware) : undefined;
  const recommendation = strata
    ? { ...tier, familyId: strata.familyId, quantization: strata.quantization, contextTokens: strata.contextTokens } : tier;
  const primary = strata ?? autoSetupStep("primary", recommendation.familyId, recommendation.quantization, recommendation.contextTokens, preferAvatar);
  if (!primary) return undefined;
  const backup = primary.familyId === "qwen3.5-4b" ? undefined
    : autoSetupStep("backup", "qwen3.5-4b", "Q4_K_M", 128 * K, preferAvatar);
  return { recommendation, steps: backup ? [primary, backup] : [primary] };
}

/** Short summary for the Auto set up control, e.g. `Qwen4 35B-A3B + 2 backups`. */
export function describeQwenAutoSetup(plan: QwenAutoSetupPlan): string {
  const primary = plan.steps.find((step) => step.role === "primary") ?? plan.steps[0]!;
  const backups = plan.steps.filter((step) => step.role === "backup").length;
  return backups > 0 ? `${primary.label} + ${backups} backup${backups === 1 ? "" : "s"}` : primary.label;
}

/** What a plan means for someone who has never heard of the parts it is made of. */
export interface PlainAutoSetup { quality: string; speed?: string; memory: string; downloadGb?: number }

export function explainAutoSetup(plan: QwenAutoSetupPlan, hardware: LocalHardware): PlainAutoSetup {
  const capable = plan.recommendation.familyId === "qwen4-35b-a3b";
  const bytes = plan.steps.reduce((total, step) => total + (step.downloadBytes ?? 0), 0);
  return {
    quality: capable
      ? "Your computer can run a capable AI model for everyday questions, writing and longer tasks."
      : "Your computer can run a small AI model that handles everyday questions and simple tasks.",
    ...(hardware.memoryKind === "host"
      ? { speed: "Without a supported graphics card, replies can take a minute or more to start. An online service is faster." } : {}),
    memory: "It leaves memory free so your other apps keep running smoothly.",
    ...(bytes ? { downloadGb: Math.ceil(bytes / 1e9) } : {}),
  };
}

/** One line describing a default's settings, e.g. `UD-IQ4_XS · 128K · q8_0 KV · MTP draft 2 (Auto) · engram on CPU`. */
export function describeLocalModelDefault(recommendation: LocalModelDefault): string {
  const context = recommendation.contextTokens >= 1024 * K ? `${recommendation.contextTokens / (1024 * K)}M` : `${recommendation.contextTokens / K}K`;
  return [
    recommendation.quantization,
    context,
    `${recommendation.kvCacheType} KV`,
    recommendation.draft ? `MTP draft ${recommendation.draft.tokens} (Auto)` : undefined,
    recommendation.cpuTensors.length ? "engram on CPU" : undefined,
  ].filter(Boolean).join(" · ");
}

/** Launch knobs a person may customize for one hardware tier without changing the family. */
export interface LocalModelDefaultOverride {
  contextTokens?: number;
  kvCacheType?: "q8_0" | "q4_0";
  /** Omit or set `off` to disable MTP draft; otherwise Auto draft with this depth. */
  draftMode?: "auto" | "off";
  draftTokens?: number;
}

/** Apply a saved override on top of the tier recommendation. Missing fields keep the recommendation. */
export function applyLocalModelDefaultOverride(
  base: LocalModelDefault,
  override?: LocalModelDefaultOverride | null,
): LocalModelDefault {
  if (!override) return base;
  const next: LocalModelDefault = { ...base, cpuTensors: [...base.cpuTensors] };
  if (override.contextTokens && override.contextTokens > 0) next.contextTokens = override.contextTokens;
  if (override.kvCacheType === "q8_0" || override.kvCacheType === "q4_0") next.kvCacheType = override.kvCacheType;
  if (override.draftMode === "off") {
    next.draft = undefined;
  } else if (override.draftTokens != null || override.draftMode === "auto") {
    const tokens = override.draftTokens ?? base.draft?.tokens ?? 2;
    next.draft = { tokens: Math.min(8, Math.max(1, tokens)), mode: "auto" };
  }
  return next;
}

/** The tier recommendation with any explicit override the person saved for that tier. */
export function resolveLocalModelDefault(
  hardware: LocalHardware,
  override?: LocalModelDefaultOverride | null,
): LocalModelDefault | undefined {
  const base = recommendLocalModel(hardware);
  return base ? applyLocalModelDefaultOverride(base, override) : undefined;
}

/**
 * Overlay a hardware-tier default onto an Avatar llama.cpp serve request.
 * Catalog fields that are model-specific (file, sampling, fitWindow, mmproj) stay;
 * window and KV always follow the resolved default. Draft depth only changes when
 * the catalog build already uses MTP, so dense models without a draft head are
 * left alone.
 */
export function avatarServeFromDefault(serve: AvatarLlamaServe, recommendation: LocalModelDefault): AvatarLlamaServe {
  const next: AvatarLlamaServe = {
    ...serve,
    window: recommendation.contextTokens,
    kv: recommendation.kvCacheType,
    ...(recommendation.cpuTensors.length ? { lazy: true } : {}),
  };
  if (serve.spec === "mtp" || serve.draftMax != null) {
    if (recommendation.draft) {
      next.spec = "mtp";
      next.draftMax = recommendation.draft.tokens;
    } else {
      const { draftMax: _draftMax, spec: _spec, ...withoutDraft } = next;
      return withoutDraft;
    }
  }
  return next;
}

/**
 * The serve request for any curated Avatar llama.cpp build on this hardware, so
 * a route loads a model the way setup did. A graphics card's own fit sizes the
 * catalog request; without one the window is held to what RAM can spare. A saved
 * choice for the hardware tier always wins for the family it was made for.
 */
export function avatarServeForHardware(
  familyId: string, serve: AvatarLlamaServe, hardware: LocalHardware, override?: LocalModelDefaultOverride | null,
): AvatarLlamaServe {
  const shared = hardware.memoryKind !== "dedicated";
  const recommended = resolveLocalModelDefault(hardware, override);
  if (recommended?.familyId === familyId && (shared || override)) return avatarServeFromDefault(serve, recommended);
  return shared ? { ...serve, window: Math.min(serve.window, sharedMemoryWindow(gib(hardware.totalMemoryBytes))) } : serve;
}

/**
 * Load options for Hermes' built-in llama.cpp activate path, derived from a
 * `recommendLocalModel` default. Hermes still sizes the launch; these are the
 * Unsloth-aligned request Avatar sends so applied vs blocked options are
 * inspectable.
 */
export function loadOptionsFromRecommendation(recommendation: LocalModelDefault): LoadOptions {
  return {
    contextTokens: recommendation.contextTokens,
    kvCacheType: recommendation.kvCacheType,
    flashAttention: recommendation.flashAttention,
    ...(recommendation.draft
      ? { draftMode: recommendation.draft.mode, draftTokens: recommendation.draft.tokens }
      : { draftMode: "off" as const }),
    ...(recommendation.cpuTensors.length ? { cpuTensors: [...recommendation.cpuTensors] } : {}),
  };
}

/** The curated llama.cpp model id for a recommendation, when that build exists. */
export function recommendedLlamacppModel(recommendation: LocalModelDefault): string | undefined {
  const family = CURATED_MODEL_FAMILIES.find((item) => item.familyId === recommendation.familyId);
  return family?.variants.find((item) => item.engine === "llamacpp" && item.quantization === recommendation.quantization)?.model;
}

/** The curated Avatar llama.cpp model id for a recommendation, when that build exists. */
export function recommendedAvatarLlamaModel(recommendation: LocalModelDefault): string | undefined {
  const family = CURATED_MODEL_FAMILIES.find((item) => item.familyId === recommendation.familyId);
  return family?.variants.find((item) => item.engine === "avatar-llama" && item.serve)?.model;
}
