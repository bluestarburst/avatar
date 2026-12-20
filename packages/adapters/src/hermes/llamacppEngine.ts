import {
  curateEngineSnapshot,
  curatedVariant,
  parseEngineSnapshot,
  type EngineAdapter,
  type EngineJob,
  type EngineSnapshot,
  type EngineSnapshotInput,
  type HermesModelReference,
  type LoadOptions,
} from "@assistant/core/harness-fleet";
import type {
  HermesLocalCatalogModel,
  HermesLocalHostSummary,
  HermesLocalRuntimeJob,
  HermesModelsCommand,
  HermesModelsResult,
} from "./managementAdapter.js";

/** Sends one local-runtime command to this computer's Hermes. */
export type HermesLocalModelsControl = (command: HermesModelsCommand) => Promise<HermesModelsResult>;

export const LLAMACPP_ENGINE_ID = "llamacpp";

/**
 * Hermes' llama.cpp runtime as a local engine. Every call goes through the
 * Assistant plugin to Hermes' public `/api/local-models/*` routes. Hermes owns
 * install, the catalog and its fit math, downloads, the router-mode server and
 * its presets. A failed job is reported with its reason; the person retries it.
 */
export class LlamacppEngineAdapter implements EngineAdapter {
  readonly engineId = LLAMACPP_ENGINE_ID;

  constructor(
    private readonly control: HermesLocalModelsControl,
    /** The Hermes profile whose llamacpp model `load` sets. */
    private readonly profileId = "default",
  ) {}

  async snapshot(): Promise<EngineSnapshot> {
    return (await this.read()).snapshot;
  }

  /** The curated snapshot plus the hardware Hermes reports for this computer. */
  async read(): Promise<{ snapshot: EngineSnapshot; host?: HermesLocalHostSummary }> {
    const status = await this.run({ operation: "local_runtime_status", includeCatalog: true });
    const snapshot = parseEngineSnapshot(llamacppSnapshot(status));
    if (!snapshot) throw new Error("Hermes reported a local model list this app cannot read.");
    return { snapshot: curateEngineSnapshot(snapshot), ...(status.host ? { host: status.host } : {}) };
  }

  async download(variantId: string): Promise<EngineJob> {
    const status = await this.run({ operation: "local_runtime_status" });
    const paused = status.jobs?.find((job) => job.state === "paused" && job.modelId === variantId);
    if (paused) return toEngineJob(await this.run({ operation: "local_runtime_resume", jobId: paused.jobId }), "download");
    // A curated build Hermes' catalog does not list comes straight from its Hugging Face files.
    const files = curatedVariant(LLAMACPP_ENGINE_ID, variantId)?.variant.files;
    if (files) return this.downloadBrowsed(files.repo, [...files.paths]);
    const started = await this.run({ operation: "local_runtime_download", modelId: variantId });
    if (!started.jobId) return { jobId: `installed:${variantId}`.slice(0, 160), kind: "download", state: "completed", variantId };
    return toEngineJob(await this.run({ operation: "local_runtime_job", jobId: started.jobId }), "download");
  }

  /** Downloads GGUF files Hermes found on Hugging Face, e.g. an Unsloth or bartowski quant. */
  async downloadBrowsed(repo: string, paths: string[]): Promise<EngineJob> {
    const started = await this.run({ operation: "local_runtime_download_browsed", repo, paths });
    if (!started.jobId) return { jobId: `installed:${repo}`.slice(0, 160), kind: "download", state: "completed" };
    return toEngineJob(await this.run({ operation: "local_runtime_job", jobId: started.jobId }), "download");
  }

  /** Reads one job's current state and byte progress. */
  async job(jobId: string): Promise<EngineJob> {
    return toEngineJob(await this.run({ operation: "local_runtime_job", jobId }), "download");
  }

  /** Installs or updates the engine on the backend Hermes chose (or the first GPU backend it offers). */
  async install(): Promise<EngineJob | undefined> {
    const status = await this.run({ operation: "local_runtime_status" });
    const backends = status.availableBackends ?? [];
    const backend = status.backend ?? backends.find((item) => item !== "cpu") ?? backends[0];
    if (!backend) throw new Error("Hermes offers no llama.cpp backend for this computer.");
    const started = await this.run({ operation: "local_runtime_install", backend });
    return started.jobId ? toEngineJob(await this.run({ operation: "local_runtime_job", jobId: started.jobId }), "install") : undefined;
  }

  /** Moves Hermes' llama.cpp pin to the qualified build (or newer) and installs it; Hermes switches its server over. */
  async update(): Promise<EngineJob | undefined> {
    const started = await this.run({ operation: "local_runtime_update_engine" });
    return started.jobId ? toEngineJob(await this.run({ operation: "local_runtime_job", jobId: started.jobId }), "update") : undefined;
  }

  async pause(jobId: string): Promise<EngineJob> {
    return toEngineJob(await this.run({ operation: "local_runtime_pause", jobId }), "download");
  }

  async resume(jobId: string): Promise<EngineJob> {
    return toEngineJob(await this.run({ operation: "local_runtime_resume", jobId }), "download");
  }

  /** Hermes has no cancel; the job is paused and its partial files deleted. */
  async cancel(jobId: string): Promise<void> {
    const job = await this.run({ operation: "local_runtime_pause", jobId });
    if (job.modelId) await this.remove(job.modelId, true);
  }

  async remove(variantId: string, allowMissing = false): Promise<void> {
    const result = await this.control({ operation: "local_runtime_remove", modelId: variantId });
    if (result.status === "ok" || (allowMissing && result.code === "not_found")) return;
    throw new Error(result.reason ?? "Hermes could not delete the model.");
  }

  async load(variantId: string, options?: LoadOptions): Promise<HermesModelReference> {
    await this.run({
      operation: "local_runtime_select_profile",
      profileId: this.profileId,
      modelId: variantId,
      ...(options && Object.keys(options).length ? { loadOptions: options } : {}),
    });
    return { version: 1, provider: LLAMACPP_ENGINE_ID, connectionId: LLAMACPP_ENGINE_ID, model: variantId };
  }

  async unload(variantId: string): Promise<void> {
    await this.run({ operation: "local_runtime_eject", modelId: variantId });
  }

  private async run(command: HermesModelsCommand): Promise<HermesModelsResult> {
    const result = await this.control(command);
    if (result.status !== "ok") throw new Error(result.reason ?? "Hermes could not complete the local model step.");
    return result;
  }
}

const JOB_STATES = { running: "running", paused: "paused", done: "completed", error: "failed" } as const;

function toEngineJob(job: HermesModelsResult | HermesLocalRuntimeJob, fallbackKind: EngineJob["kind"]): EngineJob {
  if (!job.jobId) throw new Error("Hermes did not report the job.");
  const kind: EngineJob["kind"] = job.kind === "runtime-install" ? (fallbackKind === "update" ? "update" : "install")
    : job.kind === "model-download" ? "download" : fallbackKind;
  const state = job.state && job.state in JOB_STATES ? JOB_STATES[job.state as keyof typeof JOB_STATES] : "unknown";
  return {
    jobId: job.jobId,
    kind,
    state,
    ...(job.modelId ? { variantId: job.modelId } : {}),
    ...(typeof job.doneBytes === "number"
      ? { progress: { completedBytes: job.doneBytes, ...(typeof job.totalBytes === "number" ? { totalBytes: job.totalBytes } : {}) } }
      : {}),
    ...(job.reason ? { reason: job.reason.slice(0, 512) } : {}),
  };
}

function engineState(status: HermesModelsResult): EngineSnapshotInput["state"] {
  if (status.status === "unsupported") return "unsupported";
  if (!status.installedBackends?.length) return "not-installed";
  if (status.updateAvailable) return "needs-update";
  return status.running ? "ready" : "stopped";
}

function variantStatus(row: HermesLocalCatalogModel, jobs: HermesLocalRuntimeJob[]) {
  if (row.downloadedModelId) return "installed";
  const job = jobs.find((item) => item.modelId === row.modelId || item.modelId === row.id);
  if (job?.state === "running") return "downloading";
  if (job?.state === "paused") return "paused";
  if (row.blocker === "needs_engine_update") return "needs-engine-update";
  if (row.blocker) return "too-big";
  return "available";
}

/** Maps a `local_runtime_status` result (with catalog) onto the shared engine contract. */
export function llamacppSnapshot(status: HermesModelsResult): EngineSnapshotInput {
  const jobs = status.jobs ?? [];
  const catalog = status.catalogModels ?? [];
  const known = new Set(catalog.flatMap((row) => [row.downloadedModelId, row.modelId]).filter(Boolean));
  const placement = (model: string | undefined) => {
    const facts = model ? status.models?.find((row) => row.modelId === model && row.loaded)?.placement : undefined;
    return facts && Object.keys(facts).length ? { placement: facts } : {};
  };
  const families: EngineSnapshotInput["families"] = catalog.slice(0, 112).map((row) => {
    const model = row.downloadedModelId ?? row.modelId ?? row.id;
    const job = jobs.find((item) => item.modelId === row.modelId || item.modelId === row.id);
    return {
      familyId: row.id,
      label: row.label,
      ...(row.description ? { description: row.description.slice(0, 512) } : {}),
      curated: true,
      variants: [{
        variantId: model,
        model,
        ...(row.quantization ? { quantization: row.quantization.slice(0, 40) } : {}),
        status: variantStatus(row, jobs),
        ...(row.sizeBytes !== undefined ? { [row.downloadedModelId ? "installedBytes" : "downloadBytes"]: row.sizeBytes } : {}),
        ...(row.startWindow ? { contextTokens: row.startWindow } : {}),
        ...(row.nativeContext ? { maxContextTokens: row.nativeContext } : {}),
        ...(job && !row.downloadedModelId
          ? { progress: { completedBytes: job.doneBytes, ...(job.totalBytes !== null ? { totalBytes: job.totalBytes } : {}) } }
          : {}),
        ...(row.unavailableReason ? { reason: row.unavailableReason.slice(0, 512) } : {}),
        ...placement(row.downloadedModelId),
      }],
    };
  });
  // Models Hermes staged outside its catalog, such as browsed Hugging Face quants.
  for (const staged of (status.models ?? []).filter((row) => !known.has(row.modelId)).slice(0, 128 - families.length)) {
    families.push({
      familyId: staged.modelId,
      label: staged.modelId.slice(0, 160),
      curated: false,
      variants: [{
        variantId: staged.modelId, model: staged.modelId, status: "installed", installedBytes: staged.sizeBytes,
        ...placement(staged.modelId),
      }],
    });
  }
  return {
    version: 1,
    engineId: LLAMACPP_ENGINE_ID,
    connectionId: LLAMACPP_ENGINE_ID,
    label: "Hermes built-in",
    state: engineState(status),
    ...(status.engineTag ? { engineVersion: status.engineTag.slice(0, 64) } : {}),
    families,
    jobs: jobs.slice(0, 32).map((job) => toEngineJob(job, "download")),
    ...(status.reason ? { reason: status.reason.slice(0, 512) } : {}),
  };
}
