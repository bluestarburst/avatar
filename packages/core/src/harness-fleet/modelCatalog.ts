import { z } from "zod";
import { hermesModelReferenceSchema, type HermesModelReference } from "./assistantRoles.js";
import { engineSnapshotSchema } from "./localEngines.js";


/** Hermes per-purpose model assignments stored in each device's assistant-team.json. */
export const modelPurposeSchema = z.enum(["conversation", "planning", "workers", "vision", "coding", "research"]);

const shortText = z.string().trim().min(1).max(160);

/**
 * Nonsecret memory and runtime envelope for one local model on a host,
 * carried only on on-demand `assistant.harness.v1` `model.catalog` projections.
 */
export const localModelEnvelopeSchema = z.object({
  modelId: shortText,
  label: shortText.optional(),
  parameterCount: z.number().int().nonnegative().optional(),
  runtimeRevision: z.string().trim().min(1).max(64).optional(),
  servedContextTokens: z.number().int().positive().optional(),
  peakVramBytes: z.number().int().nonnegative().optional(),
  peakRamBytes: z.number().int().nonnegative().optional(),
  staged: z.boolean().optional(),
  policy: z.enum(["auto", "manual"]).optional(),
}).strict();
export type LocalModelEnvelope = z.infer<typeof localModelEnvelopeSchema>;

/**
 * Nonsecret host local-inference runtime summary carried only on on-demand
 * `assistant.harness.v1` `model.catalog` responses (never in OpenRTC presence).
 */
export const deviceLocalRuntimeProjectionSchema = z.object({
  supported: z.boolean(),
  running: z.boolean(),
  mode: z.enum(["auto", "manual"]),
  autoStatus: z.enum(["ready", "eligible", "installing", "no_candidate", "stale", "unsupported"]),
  backend: z.enum(["cpu", "cuda", "vulkan", "metal", "hip"]).optional(),
  engineTag: z.string().trim().min(1).max(64).optional(),
  activeModelId: shortText.optional(),
  accelerator: shortText.optional(),
  memoryKind: z.enum(["host", "dedicated", "unified"]).optional(),
  totalRamBytes: z.number().int().nonnegative().optional(),
  availableRamBytes: z.number().int().nonnegative().optional(),
  reservedRamBytes: z.number().int().nonnegative().optional(),
  totalVramBytes: z.number().int().nonnegative().optional(),
  availableVramBytes: z.number().int().nonnegative().optional(),
  /** The computer's GPU memory cap for local models. Missing means 75%. */
  maxVramPercent: z.number().int().min(25).max(95).optional(),
  localModels: z.array(localModelEnvelopeSchema).max(64).optional(),
  recheckRecommended: z.boolean().optional(),
  reason: z.string().trim().min(1).max(512).optional(),
}).strict();
export type DeviceLocalRuntimeProjection = z.infer<typeof deviceLocalRuntimeProjectionSchema>;

/**
 * Nonsecret projection of one device's Hermes model connections. It is fetched
 * on demand over `assistant.harness.v1` (`model.catalog`) and is never placed in
 * OpenRTC presence. Credentials stay with the device's Hermes.
 */
export const deviceModelCatalogSchema = z.object({
  version: z.literal(1),
  deviceId: z.string().trim().min(1).max(256),
  connections: z.array(z.object({
    connectionId: z.string().trim().min(1).max(80),
    provider: z.string().trim().min(1).max(80),
    name: shortText,
    kind: z.enum(["local", "cloud"]),
    configured: z.boolean(),
    models: z.array(z.object({
      model: shortText,
      /** Installed/configured and usable now, versus "downloads when selected". */
      ready: z.boolean(),
      label: z.string().trim().max(160).optional(),
    }).strict()).max(256),
  }).strict()).max(16),
  /** Hermes' current per-purpose assignments on that device, when managed. */
  assignments: z.partialRecord(modelPurposeSchema, hermesModelReferenceSchema).optional(),
  /** The model that answers a chat turn when no override is sent. */
  defaultChatModel: hermesModelReferenceSchema.optional(),
  localRuntime: deviceLocalRuntimeProjectionSchema.optional(),
  /**
   * Per-engine families and variant statuses. Additive: `connections[].models`
   * stays the readiness source for pickers and routing, and readers that do
   * not know engines ignore this field.
   */
  engines: z.array(engineSnapshotSchema).max(8).optional(),
  reason: z.string().trim().max(512).optional(),
}).strict();
export type DeviceModelCatalog = z.infer<typeof deviceModelCatalogSchema>;
export type ModelPurpose = z.infer<typeof modelPurposeSchema>;

export function sameModelReference(left: HermesModelReference | undefined, right: HermesModelReference | undefined): boolean {
  return Boolean(left && right && left.provider === right.provider && left.model === right.model && left.connectionId === right.connectionId);
}

/** True only when the device's own Hermes reports this exact model as usable now. */
export function catalogHasReadyModel(catalog: DeviceModelCatalog | undefined, reference: HermesModelReference): boolean {
  return Boolean(catalog?.connections.some((connection) => connection.configured
    && connection.connectionId === reference.connectionId
    && connection.provider === reference.provider
    && connection.models.some((entry) => entry.ready && entry.model === reference.model)));
}

/** Ready models in picker order: local first, then configured cloud providers. */
export function readyCatalogModels(catalog: DeviceModelCatalog | undefined): HermesModelReference[] {
  if (!catalog) return [];
  const ordered = [...catalog.connections].sort((a, b) => (a.kind === b.kind ? 0 : a.kind === "local" ? -1 : 1));
  return ordered.filter((connection) => connection.configured).flatMap((connection) => connection.models
    .filter((entry) => entry.ready)
    .map((entry) => ({ version: 1 as const, provider: connection.provider, model: entry.model, connectionId: connection.connectionId })));
}

/**
 * Adapts the legacy Ollama-only `model.status` result into a catalog so a
 * controller can still show an older host's local models.
 */
export function catalogFromLegacyModelStatus(deviceId: string, status: {
  supported: boolean; provider: string; selectedModel?: string; availableModels: readonly string[]; reason?: string;
}): DeviceModelCatalog {
  const local = status.provider === "ollama";
  const provider = status.provider.slice(0, 80);
  return deviceModelCatalogSchema.parse({
    version: 1,
    deviceId,
    connections: [{
      connectionId: provider,
      provider,
      name: local ? "Ollama" : provider,
      kind: local ? "local" : "cloud",
      configured: status.supported,
      models: status.availableModels.slice(0, 256).map((model) => ({ model, ready: status.supported })),
    }],
    ...(status.selectedModel ? { defaultChatModel: { version: 1, provider, model: status.selectedModel, connectionId: provider } } : {}),
    ...(status.reason ? { reason: status.reason.slice(0, 512) } : {}),
  });
}
