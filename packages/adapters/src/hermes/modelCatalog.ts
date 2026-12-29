import {
  deviceModelCatalogSchema,
  withPurposeAssignment,
  type AssistantModelPurpose,
  type AssistantTeamConfiguration,
  type DeviceLocalRuntimeProjection,
  type DeviceModelCatalog,
  type EngineSnapshotInput,
  type HermesModelReference,
} from "@assistant/core/harness-fleet";
import type { HermesLocalRuntimeStatusResult, HermesModelsCommand, HermesModelsResult } from "./managementAdapter.js";

type ManageModels = (command: HermesModelsCommand) => Promise<HermesModelsResult>;

export interface LocalOllamaCatalogState {
  /** Server reachable and Ollama installed. */
  ready: boolean;
  installedModels: readonly string[];
  /** Curated tags that download when selected; only offered for the local device. */
  downloadable?: readonly { model: string; label?: string }[];
}

function trimmed(value: string | null | undefined, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim();
  return normalized ? normalized.slice(0, max) : undefined;
}

function nonNegativeInt(value: number | null | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.trunc(value)
    : undefined;
}

/** Hermes names why it recommends a model with a key; people read these sentences. */
const RECOMMENDATION_REASONS: Record<string, string> = {
  "product-default": "The recommended model for this hardware.",
  "best-quality-resident": "The best model that fits in this computer's memory.",
  "speed-gated-quality": "The best model that stays fast on this computer.",
};

function readableReason(value: string | null | undefined): string | undefined {
  const reason = trimmed(value, 512);
  return reason ? RECOMMENDATION_REASONS[reason] ?? reason : undefined;
}

function projectLocalRuntime(
  result: HermesLocalRuntimeStatusResult | undefined,
): DeviceLocalRuntimeProjection | undefined {
  if (!result) return undefined;
  if (result.status === "unsupported") {
    const reason = trimmed(result.reason ?? result.auto?.reason, 512);
    return {
      supported: false,
      running: false,
      mode: result.auto?.mode ?? "manual",
      autoStatus: result.auto?.status ?? "unsupported",
      ...(reason ? { reason } : {}),
    };
  }
  if (result.status === "unavailable") {
    const reason = trimmed(result.reason ?? result.auto?.reason, 512);
    return {
      supported: false,
      running: Boolean(result.running),
      mode: result.auto?.mode ?? "manual",
      autoStatus: result.auto?.status ?? "unsupported",
      ...(reason ? { reason } : {}),
    };
  }
  if (result.status === "busy") {
    const reason = trimmed(result.reason ?? result.auto?.reason, 512);
    return {
      supported: true,
      running: Boolean(result.running),
      mode: result.auto?.mode ?? "manual",
      autoStatus: result.auto?.status ?? "stale",
      ...(reason ? { reason } : {}),
    };
  }
  const supported = result.auto?.status !== "unsupported"
    && (result.availableBackends === undefined || result.availableBackends.length > 0);
  const engineTag = trimmed(result.engineTag, 64);
  const activeModelId = trimmed(result.activeModelId, 160);
  const accelerator = trimmed(result.host?.accelerator, 160);
  const memoryKind = result.host?.memoryKind === "host"
    || result.host?.memoryKind === "dedicated"
    || result.host?.memoryKind === "unified"
    ? result.host.memoryKind
    : undefined;
  const totalRamBytes = nonNegativeInt(result.host?.totalRamBytes);
  const availableRamBytes = nonNegativeInt(result.host?.availableRamBytes);
  const reservedRamBytes = nonNegativeInt(result.host?.reservedRamBytes);
  const totalVramBytes = nonNegativeInt(result.host?.totalVramBytes);
  const availableVramBytes = nonNegativeInt(result.host?.availableVramBytes);
  const maxVramPercent = nonNegativeInt(result.host?.maxVramPercent);
  const localModels = Array.isArray(result.localModels)
    ? result.localModels.slice(0, 64).flatMap((entry) => {
        const modelId = trimmed(entry?.modelId, 160);
        if (!modelId) return [];
        const label = trimmed(entry.label, 160);
        const parameterCount = nonNegativeInt(entry.parameterCount);
        const runtimeRevision = trimmed(entry.runtimeRevision, 64);
        const servedContextTokens = nonNegativeInt(entry.servedContextTokens);
        const peakVramBytes = nonNegativeInt(entry.peakVramBytes);
        const peakRamBytes = nonNegativeInt(entry.peakRamBytes);
        const policy = entry.policy === "auto" || entry.policy === "manual" ? entry.policy : undefined;
        return [{
          modelId,
          ...(label ? { label } : {}),
          ...(parameterCount !== undefined ? { parameterCount } : {}),
          ...(runtimeRevision ? { runtimeRevision } : {}),
          ...(servedContextTokens !== undefined && servedContextTokens > 0 ? { servedContextTokens } : {}),
          ...(peakVramBytes !== undefined ? { peakVramBytes } : {}),
          ...(peakRamBytes !== undefined ? { peakRamBytes } : {}),
          ...(typeof entry.staged === "boolean" ? { staged: entry.staged } : {}),
          ...(policy ? { policy } : {}),
        }];
      })
    : undefined;
  const reason = readableReason(result.auto?.reason ?? result.reason);
  return {
    supported,
    running: Boolean(result.running),
    mode: result.auto?.mode ?? "manual",
    autoStatus: result.auto?.status ?? (result.running ? "ready" : "unsupported"),
    ...(result.backend ? { backend: result.backend } : {}),
    ...(engineTag ? { engineTag } : {}),
    ...(activeModelId ? { activeModelId } : {}),
    ...(accelerator ? { accelerator } : {}),
    ...(memoryKind ? { memoryKind } : {}),
    ...(totalRamBytes !== undefined ? { totalRamBytes } : {}),
    ...(availableRamBytes !== undefined ? { availableRamBytes } : {}),
    ...(reservedRamBytes !== undefined ? { reservedRamBytes } : {}),
    ...(totalVramBytes !== undefined ? { totalVramBytes } : {}),
    ...(availableVramBytes !== undefined ? { availableVramBytes } : {}),
    ...(maxVramPercent !== undefined && maxVramPercent >= 25 && maxVramPercent <= 95 ? { maxVramPercent } : {}),
    ...(localModels && localModels.length > 0 ? { localModels } : {}),
    ...(typeof result.auto?.recheckRecommended === "boolean"
      ? { recheckRecommended: result.auto.recheckRecommended }
      : {}),
    ...(reason ? { reason } : {}),
  };
}

/**
 * Projects managed Ollama state into the shared engine snapshot. Each tag's
 * name before `:` is its family and the tag after it is the variant, so
 * `qwen3.5:0.8b` and `qwen3.5:2b` are two variants of `qwen3.5`. Installed tags
 * are `installed`; curated tags that download when selected are `available`.
 */
export function ollamaEngineSnapshot(
  state: LocalOllamaCatalogState & { version?: string },
  labelFor?: (model: string) => string | undefined,
): EngineSnapshotInput {
  const families = new Map<string, EngineSnapshotInput["families"][number]>();
  const add = (model: string, status: "installed" | "available", label?: string) => {
    const id = trimmed(model, 160);
    if (!id) return;
    const separator = id.indexOf(":");
    const familyId = separator > 0 ? id.slice(0, separator) : id;
    const tag = separator > 0 ? id.slice(separator + 1) : "latest";
    let family = families.get(familyId);
    if (!family) {
      if (families.size >= 128) return;
      family = { familyId, label: familyId, variants: [] };
      families.set(familyId, family);
    }
    if (family.variants.length >= 16 || family.variants.some((variant) => variant.variantId === id)) return;
    const variantLabel = trimmed(label ?? labelFor?.(id), 160);
    family.variants.push({
      variantId: id,
      model: id,
      ...(variantLabel ? { label: variantLabel } : {}),
      ...(tag ? { quantization: tag.slice(0, 40) } : {}),
      status,
    });
  };
  for (const model of state.installedModels) add(model, "installed");
  for (const entry of state.downloadable ?? []) add(entry.model, "available", entry.label);
  const engineVersion = trimmed(state.version, 64);
  return {
    version: 1,
    engineId: "ollama",
    connectionId: "ollama",
    label: "Ollama",
    state: state.ready ? "ready" : "stopped",
    ...(engineVersion ? { engineVersion } : {}),
    families: [...families.values()],
  };
}

/**
 * Builds the nonsecret catalog for one device from its own Hermes model status
 * and its managed Ollama / llama.cpp state. Only configured connections are ready:
 * an Ollama model is ready only when installed and reachable, while llamacpp
 * models are kept distinct from Ollama's downloadable tags.
 */
export function buildDeviceModelCatalog(input: {
  deviceId: string;
  models: HermesModelsResult | undefined;
  ollama?: LocalOllamaCatalogState;
  localRuntime?: HermesLocalRuntimeStatusResult;
  /** Legacy unmanaged hosts answer chat with this local model. */
  legacyChatModel?: string;
  /** Display name for a local tag, e.g. a 64K context variant of a curated model. */
  labelFor?: (model: string) => string | undefined;
  /** Per-engine families and variant statuses published alongside `connections`. */
  engines?: readonly EngineSnapshotInput[];
}): DeviceModelCatalog {
  const connections: DeviceModelCatalog["connections"] = [];
  const seen = new Set<string>();
  const installed = new Set(input.ollama?.installedModels ?? []);
  const label = (model: string) => {
    const value = input.labelFor?.(model)?.trim().slice(0, 160);
    return value ? { label: value } : {};
  };
  const ollamaModels = (configured: boolean, listed: readonly string[]) => {
    const names = input.ollama ? [...new Set([...input.ollama.installedModels, ...listed])] : [...listed];
    const models = names.slice(0, 256).map((model) => ({
      model,
      ready: configured && (!input.ollama || (input.ollama.ready && installed.has(model))),
      ...label(model),
    }));
    for (const entry of input.ollama?.downloadable ?? []) {
      if (models.length >= 256 || models.some((item) => item.model === entry.model)) continue;
      models.push({ model: entry.model, ready: false, ...(entry.label ? { label: entry.label.slice(0, 160) } : label(entry.model)) });
    }
    return models;
  };
  const managedLocalModels = (connectionId: string, provider: string, configured: boolean, listed: readonly string[]) => {
    const isLlamaCpp = connectionId === "llamacpp" || provider === "llamacpp";
    const runtimeModels = isLlamaCpp && input.localRuntime?.status === "ok"
      ? (input.localRuntime.models ?? []).map((entry) => entry.modelId)
      : [];
    const names = [...new Set([...listed, ...runtimeModels])];
    // Hermes starts its llama.cpp server when a profile selects a staged model,
    // so an installed engine is enough; a stopped server must not hide the route.
    const runtimeReady = !isLlamaCpp || !input.localRuntime
      || (input.localRuntime.status === "ok" && Boolean(input.localRuntime.running || input.localRuntime.backend));
    return names.slice(0, 256).map((model) => ({
      model,
      ready: configured && runtimeReady,
      ...label(model),
    }));
  };
  for (const connection of input.models?.connections ?? []) {
    if (seen.has(connection.id) || connections.length >= 16) continue;
    seen.add(connection.id);
    const local = connection.authentication === "local";
    const isOllama = connection.id === "ollama" || connection.provider === "ollama";
    connections.push({
      connectionId: connection.id,
      provider: connection.provider,
      name: connection.name,
      kind: local ? "local" : "cloud",
      configured: connection.configured,
      models: local
        ? (isOllama
            ? ollamaModels(connection.configured, connection.models)
            : managedLocalModels(connection.id, connection.provider, connection.configured, connection.models))
        : connection.models.slice(0, 256).map((model) => ({ model, ready: connection.configured })),
    });
  }
  if (!connections.some((connection) => connection.connectionId === "ollama" || connection.provider === "ollama") && input.ollama) {
    connections.unshift({
      connectionId: "ollama", provider: "ollama", name: "Ollama", kind: "local", configured: input.ollama.ready,
      models: ollamaModels(input.ollama.ready, []),
    });
  }
  const assignments = input.models?.configuration?.assignments;
  const legacy: HermesModelReference | undefined = input.legacyChatModel
    ? { version: 1, provider: "ollama", model: input.legacyChatModel, connectionId: "ollama" }
    : undefined;
  const defaultChatModel = assignments?.workers ?? legacy;
  const localRuntime = projectLocalRuntime(input.localRuntime);
  return deviceModelCatalogSchema.parse({
    version: 1,
    deviceId: input.deviceId,
    connections,
    ...(assignments ? { assignments } : {}),
    ...(defaultChatModel ? { defaultChatModel } : {}),
    ...(localRuntime ? { localRuntime } : {}),
    ...(input.engines?.length ? { engines: input.engines.slice(0, 8) } : {}),
    ...(input.models?.reason ? { reason: input.models.reason.slice(0, 512) } : {}),
  });
}

/**
 * Assigns one Hermes purpose through Hermes' own transaction: validate the
 * exact reference (tool/vision probes, installed local model), then configure
 * the complete team configuration. Hermes rejects unsuitable models.
 */
export async function assignHermesModelPurpose(
  manageModels: ManageModels,
  purpose: AssistantModelPurpose,
  reference: HermesModelReference,
): Promise<AssistantTeamConfiguration> {
  const status = await manageModels({ operation: "status" });
  if (status.status !== "ok" || !status.configuration) {
    throw new Error(status.reason ?? "Hermes model assignments are unavailable on this device.");
  }
  const validated = await manageModels({ operation: "validate", purpose, model: reference });
  if (validated.status !== "ok") {
    throw new Error(validated.reason ?? (validated.status === "busy" ? "Wait until conversations and workers are idle." : "Hermes did not accept this model for that work."));
  }
  const saved = await manageModels({ operation: "configure", configuration: withPurposeAssignment(status.configuration, purpose, reference) });
  if (saved.status !== "ok") throw new Error(saved.reason ?? "Hermes could not save the model assignment.");
  const confirmed = saved.configuration?.assignments[purpose as keyof AssistantTeamConfiguration["assignments"]];
  if (!confirmed || confirmed.model !== reference.model || confirmed.connectionId !== reference.connectionId || confirmed.provider !== reference.provider) {
    throw new Error("Hermes did not confirm the requested assignment.");
  }
  return saved.configuration!;
}
