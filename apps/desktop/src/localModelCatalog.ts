import {
  assignHermesModelPurpose,
  buildDeviceModelCatalog,
  ollamaEngineSnapshot,
  type HermesLocalRuntimeStatusResult,
  type HermesModelsCommand,
  type HermesModelsResult,
} from "@assistant/adapters/browser";
import {
  catalogModelCandidates,
  compareEngineVersions,
  curateEngineSnapshot,
  engineSnapshotSchema,
  type AssistantModelPurpose,
  type DeviceModelCatalog,
  type EngineAdapter,
  type EngineJob,
  type EngineSnapshot,
  type HarnessModelStatus,
  type HermesModelReference,
} from "@assistant/core/harness-fleet";
import { friendlyModelName } from "@assistant/ui";
import { prepareLocalModel } from "./prepareLocalModel.js";
import {
  deleteOllamaModel, getOllamaInventory, getOllamaStatus, getRuntimeInstallations, listOllamaModelDetails,
  loadOllamaModel, pullOllamaModel, subscribeOllamaProgress, updateManagedOllama,
  type NativeOllamaModelDetail, type NativeOllamaStatus,
} from "./tauriBridge.js";
import { desktopModelCatalog, type UiModelOption } from "./uiState.js";

type ManageModels = (command: HermesModelsCommand) => Promise<HermesModelsResult>;

/** Cloud connections are independent of Ollama, device memory, and local runtime status. */
export async function loadCloudModelCandidates(deviceId: string, manageModels: ManageModels) {
  const models = await manageModels({ operation: "status" });
  if (models.status !== "ok") return [];
  return catalogModelCandidates(buildDeviceModelCatalog({ deviceId, models }))
    .filter(candidate => candidate.kind === "cloud");
}

export interface LocalModelCatalogOptions {
  deviceId: string;
  manageModels?: ManageModels;
  /** The host's legacy Ollama chat model when Hermes model management is not configured. */
  legacyChatModel?: () => string | undefined;
  ollamaStatus?: () => Promise<NativeOllamaStatus | null>;
}

const curatedLabel = (model: string) => desktopModelCatalog.find((entry) => entry.id === model)?.label;

const GIB = 1024 ** 3;

/** Shown when a model needs a newer managed Ollama than the running server. */
export const UPDATE_RUNTIMES_FOR_MODEL = "Update managed runtimes to use this model";

/** True only when the running server reports a version below the model's minimum. An unknown version is not blocked. */
export function needsNewerOllama(entry: Pick<UiModelOption, "minimumOllamaVersion">, runningVersion: string | null | undefined): boolean {
  return Boolean(entry.minimumOllamaVersion && runningVersion && compareEngineVersions(runningVersion, entry.minimumOllamaVersion) < 0);
}

/** The managed-runtime download rule (managed_ollama::candidates): twice the file plus 2 GiB free. */
export function fitsStorage(entry: Pick<UiModelOption, "downloadBytes">, availableBytes: number | null | undefined): boolean {
  if (entry.downloadBytes === undefined || availableBytes === undefined || availableBytes === null) return true;
  return entry.downloadBytes * 2 + 2 * GIB <= availableBytes;
}

/** Catalog models this desktop can download now, excluding those it already has. */
function downloadableCatalogEntries(memoryGb: number | undefined, storageBytes: number | null | undefined, have: ReadonlySet<string>) {
  return desktopModelCatalog
    .filter((entry) => !have.has(entry.id))
    .filter((entry) => memoryGb === undefined || entry.minimumMemoryGb <= memoryGb)
    .filter((entry) => fitsStorage(entry, storageBytes));
}

/** A GPU-capped (or earlier context) copy Avatar made of an installed model. */
const isOllamaCopy = (model: string) => model.startsWith("avatar-") || model.startsWith("assistant-");

const needsVerification = (model: string) =>
  desktopModelCatalog.some((entry) => entry.id === model && entry.requiresSetupVerification);

/** Install and verify a catalog model on this computer without changing its profiles. */
export async function setupOllamaModel(model: string, report: (message: string) => void): Promise<string> {
  const entry = desktopModelCatalog.find(item => item.id === model);
  if (!entry) throw new Error("Choose a model from the Ollama setup list.");
  await prepareLocalModel(model, report, async status => {
    if (status.systemMemoryGb != null && status.systemMemoryGb < entry.minimumMemoryGb) {
      throw new Error(`This model needs at least ${entry.minimumMemoryGb} GB of memory.`);
    }
    if (!status.models.includes(model) && !fitsStorage(entry, status.availableStorageBytes)) {
      throw new Error("Free more disk space before setting up this model.");
    }
    if (!entry.minimumOllamaVersion) return;
    if (status.version && !needsNewerOllama(entry, status.version)) return;
    const installations = await getRuntimeInstallations();
    if (!installations?.some(runtime => runtime.runtime === "ollama" && runtime.selected?.ownership === "managed")) {
      throw new Error(`Update your Ollama installation to ${entry.minimumOllamaVersion} or newer, then retry setup.`);
    }
    report("Updating managed Ollama…");
    const outcome = await updateManagedOllama();
    const updated = await getOllamaStatus(model);
    if (!updated?.version || needsNewerOllama(entry, updated.version)) {
      throw new Error(outcome ?? UPDATE_RUNTIMES_FOR_MODEL);
    }
  });
  report("Checking that Ollama can serve the model at 64K context…");
  await loadOllamaModel(model, { verify: true });
  return model;
}

function toLocalRuntimeStatus(result: HermesModelsResult | undefined): HermesLocalRuntimeStatusResult | undefined {
  if (!result) return undefined;
  if (result.status !== "ok" && !result.reason && !result.auto) return undefined;
  return {
    status: result.status === "conflict" ? "unavailable" : result.status,
    version: result.version,
    enabled: result.enabled,
    backend: result.backend,
    engineTag: result.engineTag,
    running: result.running,
    activeModelId: result.activeModelId,
    models: result.models,
    localModels: result.localModels,
    availableBackends: result.availableBackends,
    jobs: result.jobs,
    host: result.host,
    auto: result.auto,
    reason: result.reason,
  };
}

const ollamaReference = (model: string): HermesModelReference =>
  ({ version: 1, provider: "ollama", connectionId: "ollama", model });

const downloadJobs = new Map<string, EngineJob>();

/** The window Avatar serves Ollama models at, and the floor every route needs. */
const SERVED_CONTEXT_TOKENS = 65536;

/** What an Ollama inventory reports, from this computer or another device's runtime snapshot. */
export type OllamaInventory = Pick<NativeOllamaStatus, "installed" | "serverReachable" | "models"> & {
  version?: string | null;
  systemMemoryGb?: number | null;
  availableStorageBytes?: number | null;
};

/**
 * Installed tags and the curated families as an engine snapshot, with what
 * `/api/show` says about each installed tag when the details are known.
 * Curated tags this device cannot take stay listed with the reason.
 */
export function ollamaInventorySnapshot(
  local: OllamaInventory | null | undefined,
  details: readonly NativeOllamaModelDetail[] = [],
  jobs: readonly EngineJob[] = [],
): EngineSnapshot {
  const detailFor = new Map(details.map((item) => [item.model, item]));
  const installed = (local?.models ?? []).filter((model) => !isOllamaCopy(model));
  const raw = ollamaEngineSnapshot({
    ready: Boolean(local?.installed && local.serverReachable),
    installedModels: installed,
    ...(local?.version ? { version: local.version } : {}),
  });
  const curated = curateEngineSnapshot(engineSnapshotSchema.parse({
    ...raw,
    ...(local?.installed ? {} : { state: "not-installed" }),
    families: raw.families.map((family) => ({
      ...family,
      label: friendlyModelName(family.familyId).slice(0, 160),
      variants: family.variants.map((variant) => {
        const detail = detailFor.get(variant.model);
        return {
          ...variant,
          ...(detail?.quantization ? { quantization: detail.quantization } : {}),
          ...(detail?.installedBytes ? { installedBytes: detail.installedBytes } : {}),
          ...(detail?.contextTokens ? { contextTokens: detail.contextTokens } : {}),
          ...(detail?.nativeContextTokens ? { maxContextTokens: detail.nativeContextTokens } : {}),
        };
      }),
    })),
  }));
  const memoryGb = local?.systemMemoryGb ?? undefined;
  return engineSnapshotSchema.parse({
    ...curated,
    families: curated.families.map((family) => ({
      ...family,
      variants: family.variants.map((variant) => {
        const entry = desktopModelCatalog.find((item) => item.id === variant.model);
        const job = jobs.find((item) => item.variantId === variant.variantId && item.state === "running");
        const gate = variant.status !== "available" || !entry ? undefined
          : memoryGb !== undefined && entry.minimumMemoryGb > memoryGb ? { status: "too-big", reason: `Needs ${entry.minimumMemoryGb} GB of memory.` }
            : !fitsStorage(entry, local?.availableStorageBytes) ? { status: "too-big", reason: "Free more disk space to download this model." }
              : undefined;
        return {
          ...variant,
          contextTokens: variant.contextTokens ?? Math.min(SERVED_CONTEXT_TOKENS, variant.maxContextTokens ?? SERVED_CONTEXT_TOKENS),
          // Curated minimums are whole gigabytes of system memory.
          ...(entry ? { requiredMemoryBytes: entry.minimumMemoryGb * 1e9 } : {}),
          ...(job ? { status: "downloading", ...(job.progress ? { progress: job.progress } : {}) } : gate),
        };
      }),
    })),
    ...(jobs.length ? { jobs: jobs.slice(-32) } : {}),
  });
}

/** Installed tags and downloadable catalog models on this computer. */
async function ollamaSnapshot(local: NativeOllamaStatus | null | undefined): Promise<EngineSnapshot> {
  const details = await listOllamaModelDetails().catch(() => []);
  return ollamaInventorySnapshot(local, details, [...downloadJobs.values()]);
}

/** This computer's Ollama behind the shared local-engine contract. */
export const ollamaEngine: EngineAdapter = {
  engineId: "ollama",
  snapshot: async () => ollamaSnapshot(await getOllamaInventory()),
  async download(variantId) {
    const jobId = `pull:${variantId}`;
    const running = downloadJobs.get(jobId);
    if (running?.state === "running") return running;
    const job: EngineJob = { jobId, kind: "download", state: "running", variantId };
    downloadJobs.set(jobId, job);
    const stop = await subscribeOllamaProgress((progress) => {
      const current = downloadJobs.get(jobId);
      if (current?.state !== "running" || progress.model !== variantId || progress.completed == null) return;
      downloadJobs.set(jobId, {
        ...current,
        progress: { completedBytes: progress.completed, ...(progress.total ? { totalBytes: progress.total } : {}) },
      });
    });
    void pullOllamaModel(variantId)
      .then(() => { downloadJobs.set(jobId, { ...job, state: "completed" }); })
      .catch((error) => { downloadJobs.set(jobId, { ...job, state: "failed", reason: String(error).slice(0, 512) }); })
      .finally(() => stop?.());
    return job;
  },
  pause: async () => { throw new Error("Ollama downloads cannot be paused."); },
  cancel: async () => { throw new Error("Ollama downloads cannot be cancelled."); },
  async remove(variantId) {
    await deleteOllamaModel(variantId);
  },
  async load(variantId, options) {
    if (options?.gpuLayers !== undefined) throw new Error("Use the profile's GPU memory cap to limit Ollama's GPU layers.");
    await loadOllamaModel(variantId, { verify: needsVerification(variantId), ...options });
    return ollamaReference(variantId);
  },
};

/** This desktop's catalog, read from its own Hermes and managed Ollama. */
export async function loadLocalModelCatalog(options: LocalModelCatalogOptions): Promise<DeviceModelCatalog> {
  const [models, localRuntimeRaw, ollama] = await Promise.all([
    options.manageModels?.({ operation: "status" }).catch(() => undefined),
    options.manageModels?.({ operation: "local_runtime_status" }).catch(() => undefined),
    (options.ollamaStatus ?? getOllamaInventory)().catch(() => null),
  ]);
  const managed = models?.status === "ok" ? models : undefined;
  const localRuntime = toLocalRuntimeStatus(localRuntimeRaw);
  const local = ollama && ollama.provider !== "external" ? ollama : undefined;
  const legacyChatModel = managed?.configuration ? undefined : options.legacyChatModel?.();
  // A copy stays listed only while an assignment still names it.
  const assigned = new Set([
    ...Object.values(managed?.configuration?.assignments ?? {}).map((reference) => reference.model),
    ...(legacyChatModel ? [legacyChatModel] : []),
  ]);
  const offered = (model: string) => !isOllamaCopy(model) || assigned.has(model);
  const installed = (local?.models ?? []).filter(offered);
  const memory = local?.systemMemoryGb ?? undefined;
  const engine = local ? await ollamaSnapshot(local).catch(() => undefined) : undefined;
  return buildDeviceModelCatalog({
    deviceId: options.deviceId,
    models: managed && {
      ...managed,
      connections: managed.connections?.map((connection) => (
        connection.authentication === "local" && (connection.id === "ollama" || connection.provider === "ollama")
          ? { ...connection, models: connection.models.filter(offered) }
          : connection
      )),
    },
    ...(local ? {
      ollama: {
        ready: local.installed && local.serverReachable,
        installedModels: installed,
        downloadable: downloadableCatalogEntries(memory, local.availableStorageBytes, new Set(installed))
          .map((entry) => ({ model: entry.id, label: entry.label })),
      },
    } : {}),
    ...(localRuntime ? { localRuntime } : {}),
    ...(legacyChatModel ? { legacyChatModel } : {}),
    ...(engine ? { engines: [engine] } : {}),
    labelFor: (model) => curatedLabel(model) ?? (isOllamaCopy(model) ? friendlyModelName(model) : undefined),
  });
}

/** Downloads a not-yet-installed local model and checks that Hermes gets its context window. */
export async function prepareLocalModelReference(reference: HermesModelReference, report: (message: string) => void = () => undefined): Promise<HermesModelReference> {
  if (reference.provider !== "ollama") return reference;
  const entry = desktopModelCatalog.find((item) => item.id === reference.model);
  if (entry && needsNewerOllama(entry, (await getOllamaStatus().catch(() => null))?.version)) {
    throw new Error(UPDATE_RUNTIMES_FOR_MODEL);
  }
  await prepareLocalModel(reference.model, report);
  report(`Loading ${reference.model}…`);
  await ollamaEngine.load(reference.model);
  return reference;
}

/** Profiles offer installed source tags; an Avatar copy appears only while it is selected. */
export function hideOllamaCopies(status: HarnessModelStatus): HarnessModelStatus {
  const offered = (model: string) => !isOllamaCopy(model) || model === status.selectedModel;
  return {
    ...status,
    availableModels: status.provider === "ollama" ? status.availableModels.filter(offered) : status.availableModels,
    connections: status.connections?.map(connection => connection.id === "ollama"
      ? { ...connection, models: connection.models.filter(offered) } : connection),
  };
}

/** Assigns a background purpose on this desktop, preparing a local model first. */
export async function assignLocalModelPurpose(
  manageModels: ManageModels,
  purpose: AssistantModelPurpose,
  reference: HermesModelReference,
  report?: (message: string) => void,
): Promise<void> {
  await assignHermesModelPurpose(manageModels, purpose, await prepareLocalModelReference(reference, report));
}
