import { z } from "zod";
import type { HermesModelReference } from "./assistantRoles.js";

/**
 * Shared local-engine contract. Each local inference engine on a device
 * (managed Ollama, Hermes' llama.cpp runtime, …) publishes one
 * `EngineSnapshot`: its model families, each family's variants (quantizations
 * or sizes) and each variant's status on that device. Snapshots ride on the
 * on-demand `model.catalog` projection and are never placed in OpenRTC
 * presence. A snapshot is a point-in-time read; callers refresh it on
 * lifecycle events (catalog request, job finished, settings opened), never on
 * an app-level timer.
 */

const shortText = z.string().trim().min(1).max(160);
const identifier = z.string().trim().min(1).max(160);
const bytes = z.number().int().nonnegative();

/** Statuses a variant can have on one device. */
export const MODEL_VARIANT_STATUSES = [
  "installed",
  "downloading",
  "paused",
  "available",
  "too-big",
  "needs-engine-update",
  "unsupported",
] as const;
export type KnownModelVariantStatus = typeof MODEL_VARIANT_STATUSES[number];
/** `unknown` is what an older reader sees for a status a newer device sends. */
export type ModelVariantStatus = KnownModelVariantStatus | "unknown";

/** Engine-level states. */
export const ENGINE_STATES = ["ready", "starting", "stopped", "not-installed", "needs-update", "unsupported"] as const;
export type EngineState = typeof ENGINE_STATES[number] | "unknown";

/** Background job states. */
export const ENGINE_JOB_STATES = ["queued", "running", "paused", "failed", "completed", "cancelled"] as const;
export type EngineJobState = typeof ENGINE_JOB_STATES[number] | "unknown";

export const ENGINE_JOB_KINDS = ["download", "install", "update", "verify", "remove"] as const;
export type EngineJobKind = typeof ENGINE_JOB_KINDS[number] | "unknown";

/**
 * Accepts any short status token and maps values this build does not know to
 * `unknown`, so a newer device never makes an older reader drop the snapshot.
 */
function forwardCompatibleEnum<const T extends readonly string[]>(values: T) {
  const known = new Set<string>(values);
  return z.string().trim().min(1).max(40)
    .transform((value): T[number] | "unknown" => (known.has(value) ? value as T[number] : "unknown"));
}

export const modelVariantStatusSchema = forwardCompatibleEnum(MODEL_VARIANT_STATUSES);
export const engineStateSchema = forwardCompatibleEnum(ENGINE_STATES);
export const engineJobStateSchema = forwardCompatibleEnum(ENGINE_JOB_STATES);
export const engineJobKindSchema = forwardCompatibleEnum(ENGINE_JOB_KINDS);

/** Byte progress of a download or other job. */
export const engineProgressSchema = z.object({
  completedBytes: bytes,
  totalBytes: bytes.optional(),
}).strict();

/**
 * One installable/selectable build of a family on one engine, e.g. a single
 * quantization. `model` is the exact engine model id a `HermesModelReference`
 * names once the variant is installed.
 */
export const modelVariantSchema = z.object({
  variantId: identifier,
  model: shortText,
  label: shortText.optional(),
  /** Quantization or size tag, e.g. `Q4_K_M` or `8b`. */
  quantization: z.string().trim().min(1).max(40).optional(),
  status: modelVariantStatusSchema,
  downloadBytes: bytes.optional(),
  installedBytes: bytes.optional(),
  /** Memory the engine needs to serve the variant at `contextTokens`. */
  requiredMemoryBytes: bytes.optional(),
  contextTokens: z.number().int().positive().optional(),
  /** The largest window the model supports, e.g. its trained context. */
  maxContextTokens: z.number().int().positive().optional(),
  progress: engineProgressSchema.optional(),
  /** Measured on the running engine while the variant is resident. */
  placement: z.object({
    grantedContextTokens: z.number().int().positive().optional(),
    /** Some weights stay in system RAM instead of GPU memory. */
    spilled: z.boolean().optional(),
  }).strict().optional(),
  /** Why the variant is not usable, e.g. for `too-big` or `needs-engine-update`. */
  reason: z.string().trim().min(1).max(512).optional(),
}).strict();
export type ModelVariant = z.infer<typeof modelVariantSchema>;

/** A model family (e.g. "Qwen3.5 8B") and its variants on one engine. */
export const modelFamilySchema = z.object({
  familyId: identifier,
  label: shortText,
  description: z.string().trim().min(1).max(512).optional(),
  parameterCount: z.number().int().nonnegative().optional(),
  /** Capability tokens such as `tools` or `vision`. Unknown tokens are kept. */
  capabilities: z.array(z.string().trim().min(1).max(40)).max(16).optional(),
  /** Curated by Assistant versus discovered on the engine. */
  curated: z.boolean().optional(),
  variants: z.array(modelVariantSchema).min(1).max(16),
}).strict();
export type ModelFamily = z.infer<typeof modelFamilySchema>;

/** A background job the engine runs for a variant (download, install, …). */
export const engineJobSchema = z.object({
  jobId: identifier,
  kind: engineJobKindSchema,
  state: engineJobStateSchema,
  variantId: identifier.optional(),
  progress: engineProgressSchema.optional(),
  reason: z.string().trim().min(1).max(512).optional(),
}).strict();
export type EngineJob = z.infer<typeof engineJobSchema>;

/** One engine's published state on one device. */
export const engineSnapshotSchema = z.object({
  version: z.literal(1),
  /** Engine kind, e.g. `ollama` or `llamacpp`. */
  engineId: z.string().trim().min(1).max(40),
  /** The Hermes connection whose model references name this engine's variants. */
  connectionId: z.string().trim().min(1).max(80),
  label: shortText,
  state: engineStateSchema,
  engineVersion: z.string().trim().min(1).max(64).optional(),
  families: z.array(modelFamilySchema).max(128),
  jobs: z.array(engineJobSchema).max(32).optional(),
  reason: z.string().trim().min(1).max(512).optional(),
}).strict();
export type EngineSnapshot = z.infer<typeof engineSnapshotSchema>;
/** The wire shape before status normalization. */
export type EngineSnapshotInput = z.input<typeof engineSnapshotSchema>;

/** Options an engine applies when it loads a variant for serving. */
export const loadOptionsSchema = z.object({
  contextTokens: z.number().int().positive().optional(),
  /** GPU layers to offload; missing lets the engine decide. */
  gpuLayers: z.number().int().nonnegative().optional(),
  /** Keep the model loaded after the last request, in seconds. */
  keepAliveSeconds: z.number().int().nonnegative().optional(),
  /** KV cache quantization, e.g. `f16`, `q8_0` or `q4_0`. */
  kvCacheType: z.string().trim().min(1).max(16).optional(),
  /** Mixture-of-experts layers whose expert weights stay on the CPU. */
  cpuMoeLayers: z.number().int().nonnegative().optional(),
  /** Speculative decoding with a draft model; `auto` lets the engine decide. */
  draftMode: z.enum(["auto", "off"]).optional(),
  /** MTP (or other) draft depth when `draftMode` is not `off`. */
  draftTokens: z.number().int().positive().max(8).optional(),
  /** Keep flash attention on when the engine supports it. */
  flashAttention: z.boolean().optional(),
  /**
   * Tensor-name prefixes kept in system memory (e.g. Engram
   * `per_layer_token_embd`). Empty means the engine decides.
   */
  cpuTensors: z.array(z.string().trim().min(1).max(80)).max(16).optional(),
}).strict();
export type LoadOptions = z.infer<typeof loadOptionsSchema>;

/**
 * What one engine implementation provides. Implementations own their own
 * transport and process lifecycle; callers read `snapshot()` on lifecycle
 * events and never poll it on a timer.
 */
export interface EngineAdapter {
  readonly engineId: string;
  snapshot(): Promise<EngineSnapshot>;
  /** Starts (or resumes) fetching a variant; resolves once the job is accepted. */
  download(variantId: string): Promise<EngineJob>;
  pause(jobId: string): Promise<EngineJob>;
  cancel(jobId: string): Promise<void>;
  remove(variantId: string): Promise<void>;
  /** Loads an installed variant and returns the reference Hermes should use. */
  load(variantId: string, options?: LoadOptions): Promise<HermesModelReference>;
  /** Unloads a served variant and keeps its files. */
  unload?(variantId: string): Promise<void>;
}

/** Parses an untrusted snapshot; returns undefined when it does not fit the contract. */
export function parseEngineSnapshot(value: unknown): EngineSnapshot | undefined {
  const parsed = engineSnapshotSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

/** Variants of a snapshot that are installed, with their family. */
export function installedEngineVariants(snapshot: EngineSnapshot): Array<{ family: ModelFamily; variant: ModelVariant }> {
  return snapshot.families.flatMap((family) => family.variants
    .filter((variant) => variant.status === "installed")
    .map((variant) => ({ family, variant })));
}
