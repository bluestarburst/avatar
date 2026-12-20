/**
 * Curated baseline local models Avatar recommends for desktop hosts.
 * Auto set up and Dynamic mode preference order share this Qwen ladder;
 * other families stay available for manual / self-modification installs.
 * Sizes are typical GPU footprints after Hermes places the model (not file size).
 */
export type BaselineHostClass =
  | "nvidia-24gb"
  | "apple-unified-36gb"
  | "apple-unified-64gb-plus"
  | "constrained-8-12gb";

export type BaselineScenario = "agent-chat" | "research-long-context" | "vram-contended";

export interface BaselineModel {
  id: string;
  label: string;
  engine: "llamacpp" | "ollama";
  model: string;
  /** Typical GPU memory Hermes leaves on the card once weights are placed. */
  needBytes: number;
  /** Warm-prompt measurements used when a host has not run this model yet. */
  performance: { firstTokenMs: number; tokensPerSecond: number; contextTokens: number };
  /** Host classes where this model is a recommended default. */
  hosts: readonly BaselineHostClass[];
}

const GB = 1024 ** 3;

/** Preference order: best first. Dynamic mode ranks installed curated models the same way. */
export const BASELINE_DESKTOP_MODELS: readonly BaselineModel[] = Object.freeze([
  {
    id: "qwen4-35b-a3b-udiq4",
    label: "Qwen4 35B-A3B (llama.cpp Unsloth)",
    engine: "llamacpp",
    model: "hf.co/unsloth/Qwen4-35B-A3B-GGUF:UD-IQ4_XS",
    needBytes: 4 * GB,
    performance: { firstTokenMs: 400, tokensPerSecond: 90, contextTokens: 128 * 1024 },
    hosts: ["nvidia-24gb", "apple-unified-64gb-plus"],
  },
  {
    id: "qwen3.8-27b-udq4",
    label: "Qwen3.8 27B (llama.cpp)",
    engine: "llamacpp",
    model: "hf.co/unsloth/Qwen3.8-27B-GGUF:UD-Q4_K_M",
    needBytes: 16 * GB,
    performance: { firstTokenMs: 500, tokensPerSecond: 45, contextTokens: 128 * 1024 },
    hosts: ["nvidia-24gb", "apple-unified-64gb-plus", "apple-unified-36gb"],
  },
  {
    id: "qwen3.5-9b",
    label: "qwen3.5:9b (Ollama)",
    engine: "ollama",
    model: "qwen3.5:9b",
    needBytes: 7 * GB,
    performance: { firstTokenMs: 600, tokensPerSecond: 55, contextTokens: 64 * 1024 },
    hosts: ["apple-unified-36gb", "constrained-8-12gb"],
  },
  {
    id: "qwen3.5-4b",
    label: "qwen3.5:4b (Ollama)",
    engine: "ollama",
    model: "qwen3.5:4b",
    needBytes: 3.5 * GB,
    performance: { firstTokenMs: 250, tokensPerSecond: 80, contextTokens: 64 * 1024 },
    hosts: ["nvidia-24gb", "apple-unified-36gb", "apple-unified-64gb-plus", "constrained-8-12gb"],
  },
]);

export interface SimulatedHost {
  class: BaselineHostClass;
  displayName: string;
  /** Budget for local models after Avatar's VRAM cap. */
  freeBytes: number;
  /** Installed baseline model ids on this host. */
  installed: readonly string[];
}

/** Representative Avatar desktop hosts used by recovery E2E tests. */
export const SIMULATED_DESKTOP_HOSTS: readonly SimulatedHost[] = Object.freeze([
  {
    class: "nvidia-24gb",
    displayName: "Windows · RTX 4090 24 GB (75% budget ≈ 18 GB)",
    freeBytes: 18 * GB,
    installed: ["qwen4-35b-a3b-udiq4", "qwen3.8-27b-udq4", "qwen3.5-4b"],
  },
  {
    class: "apple-unified-64gb-plus",
    displayName: "macOS · Apple M-series ≥64 GB unified",
    freeBytes: 48 * GB,
    installed: ["qwen4-35b-a3b-udiq4", "qwen3.8-27b-udq4", "qwen3.5-4b"],
  },
  {
    class: "apple-unified-36gb",
    displayName: "macOS · Apple M-series ~36 GB unified",
    freeBytes: 24 * GB,
    installed: ["qwen3.8-27b-udq4", "qwen3.5-9b", "qwen3.5-4b"],
  },
  {
    class: "constrained-8-12gb",
    displayName: "Laptop · 8–12 GB GPU / unified",
    freeBytes: 8 * GB,
    installed: ["qwen3.5-9b", "qwen3.5-4b"],
  },
]);

/** Baseline models installed on a simulated host, preference order preserved. */
export function installedBaselines(host: SimulatedHost): BaselineModel[] {
  const want = new Set(host.installed);
  return BASELINE_DESKTOP_MODELS.filter(model => want.has(model.id) && model.hosts.includes(host.class));
}

/**
 * Which baseline model Dynamic mode should prefer for a scenario on this host
 * when every installed model is warm and memory is at `freeBytes` (or the host default).
 */
export function expectedBaselineFor(host: SimulatedHost, scenario: BaselineScenario, freeBytes = host.freeBytes): BaselineModel {
  const floorsContext = scenario === "research-long-context" || scenario === "agent-chat";
  const candidates = installedBaselines(host);
  const contended = scenario === "vram-contended" ? Math.min(freeBytes, 6 * GB) : freeBytes;
  for (const model of candidates) {
    if (model.needBytes > contended) continue;
    if (floorsContext && model.performance.contextTokens < 128 * 1024) continue;
    if (model.performance.firstTokenMs > 2000) continue;
    if (model.performance.tokensPerSecond < 30) continue;
    return model;
  }
  // Nothing meets every floor: the first that fits, else the smallest installed.
  return candidates.find(model => model.needBytes <= contended) ?? candidates[candidates.length - 1]!;
}
