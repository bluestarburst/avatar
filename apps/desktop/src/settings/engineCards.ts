import { curatedVariant, type EngineJob, type EngineSnapshot, type ModelFamily, type ModelVariant } from "@assistant/core/harness-fleet";

/** Hugging Face organizations people recognise, by their lowercase id. */
const PROVIDERS: Record<string, string> = {
  unsloth: "Unsloth",
  bartowski: "bartowski",
  "mlx-community": "mlx-community",
  "prism-ml": "PrismML",
  prismml: "PrismML",
  nvidia: "NVIDIA",
  "ggml-org": "ggml-org",
  "lmstudio-community": "LM Studio Community",
  qwen: "Qwen",
  google: "Google",
  "meta-llama": "Meta",
  mistralai: "Mistral AI",
  microsoft: "Microsoft",
};

/**
 * Who publishes a model, from its id: `hf.co/unsloth/…` and `unsloth/…` are
 * Unsloth; an id without an organization is the engine's own library.
 */
export function modelProvider(model: string, fallback = "Official"): string {
  const path = model.replace(/^hf\.co\//iu, "");
  const slash = path.indexOf("/");
  if (slash <= 0) return fallback;
  const organization = path.slice(0, slash);
  return PROVIDERS[organization.toLowerCase()] ?? organization;
}

/** `65536` → `64K`, `1048576` → `1M`. */
export function formatContext(tokens: number): string {
  if (tokens >= 1024 * 1024) return `${Number((tokens / (1024 * 1024)).toFixed(1))}M`;
  return `${Math.round(tokens / 1024)}K`;
}

/** `64K–256K` from the served and largest windows, or one of them when only one is known. */
export function contextRange(variant: Pick<ModelVariant, "contextTokens" | "maxContextTokens">): string | undefined {
  const { contextTokens: low, maxContextTokens: high } = variant;
  if (low && high && formatContext(low) !== formatContext(high)) return `${formatContext(Math.min(low, high))}–${formatContext(Math.max(low, high))}`;
  const one = low ?? high;
  return one ? formatContext(one) : undefined;
}

export function formatSize(bytes: number): string {
  if (bytes >= 1e9) return `${Number((bytes / 1e9).toFixed(1))} GB`;
  return `${Math.max(1, Math.round(bytes / 1e6))} MB`;
}

export type VariantView =
  | { kind: "installed" }
  | { kind: "downloading"; percent?: number; jobId?: string }
  | { kind: "paused"; percent?: number; jobId?: string }
  | { kind: "available" }
  | { kind: "failed"; reason: string }
  | { kind: "blocked"; label: string; reason?: string };

const percentOf = (progress: ModelVariant["progress"]) => progress?.totalBytes
  ? Math.min(100, Math.floor(100 * progress.completedBytes / progress.totalBytes)) : undefined;

/** What a row shows and offers for one variant, with the engine's jobs taken into account. */
export function variantView(variant: ModelVariant, jobs: readonly EngineJob[] = []): VariantView {
  const job = [...jobs].reverse().find(item => item.variantId === variant.variantId && item.kind !== "remove");
  if (variant.status === "installed") return { kind: "installed" };
  if (job?.state === "failed") return { kind: "failed", reason: job.reason ?? "The download did not finish." };
  if (job?.state === "running" || job?.state === "queued" || variant.status === "downloading") {
    return { kind: "downloading", percent: percentOf(job?.progress ?? variant.progress), ...(job ? { jobId: job.jobId } : {}) };
  }
  if (job?.state === "paused" || variant.status === "paused") {
    return { kind: "paused", percent: percentOf(job?.progress ?? variant.progress), ...(job ? { jobId: job.jobId } : {}) };
  }
  if (variant.status === "available") return { kind: "available" };
  const label = variant.status === "too-big" ? "Too big" : variant.status === "needs-engine-update" ? "Needs update"
    : variant.status === "unsupported" ? "Unsupported" : "Unavailable";
  return { kind: "blocked", label, ...(variant.reason ? { reason: variant.reason } : {}) };
}

/** The variant a row starts on: an installed or in-progress one, else the recommended build, else the first. */
export function defaultVariant(family: ModelFamily, jobs: readonly EngineJob[] = [], recommendedQuantization?: string): ModelVariant {
  const rank = (variant: ModelVariant) => {
    const view = variantView(variant, jobs).kind;
    if (view === "downloading" || view === "paused" || view === "failed") return 0;
    if (view === "installed") return 1;
    return variant.quantization === recommendedQuantization ? 2 : view === "available" ? 3 : 4;
  };
  return [...family.variants].sort((a, b) => rank(a) - rank(b))[0]!;
}

/** Families grouped by who publishes them, keeping the engine's order inside each group. */
export function familiesByProvider(snapshot: EngineSnapshot, fallback?: string): Array<{ provider: string; families: ModelFamily[] }> {
  const groups = new Map<string, ModelFamily[]>();
  for (const family of snapshot.families) {
    const model = family.variants[0]!.model;
    // A curated llama.cpp build is published by its Hugging Face repo's organization.
    const provider = modelProvider(curatedVariant(snapshot.engineId, model)?.variant.files?.repo ?? model, fallback);
    groups.set(provider, [...(groups.get(provider) ?? []), family]);
  }
  return [...groups].map(([provider, families]) => ({ provider, families }));
}

/** Marks the Ollama variant the device is setting up as downloading, or failed when setup stopped. */
export function withSetupProgress(snapshot: EngineSnapshot, progress: {
  model?: string | null; phase: string; status: string; completed?: number | null; total?: number | null;
} | undefined): EngineSnapshot {
  if (!progress?.model) return snapshot;
  // Setup finished: show the tag installed until the device's next snapshot lists it.
  if (progress.phase === "ready") {
    return { ...snapshot, families: snapshot.families.map(family => ({
      ...family,
      variants: family.variants.map(variant => variant.variantId === progress.model ? { ...variant, status: "installed" as const } : variant),
    })) };
  }
  const failed = progress.phase === "error";
  const job: EngineJob = {
    jobId: `setup:${progress.model}`.slice(0, 160),
    kind: "download",
    state: failed ? "failed" : "running",
    variantId: progress.model,
    ...(progress.completed != null ? { progress: { completedBytes: progress.completed, ...(progress.total ? { totalBytes: progress.total } : {}) } } : {}),
    ...(failed ? { reason: progress.status.slice(0, 512) } : {}),
  };
  return { ...snapshot, jobs: [...(snapshot.jobs ?? []).filter(item => item.variantId !== progress.model), job] };
}
