import {
  deviceModelCatalogSchema,
  harnessDescriptorSchema,
  harnessEditableProfileSchema,
  harnessModelStatusSchema,
  roleExecuteResultSchema,
  type AssistantModelPurpose,
  type DeviceModelCatalog,
  type HermesModelReference,
  type RoleExecuteResult,
  hermesJobSchema,
  type HarnessCommand,
  type HarnessDescriptor,
  type HarnessProfilePatch,
  type HarnessRpcClient,
  type HarnessRpcRoute,
  type HermesJob,
} from "@assistant/core/harness-fleet";
import type {
  HermesFeatureStatus,
  HermesJobDraft,
  HermesLocalModelStatus,
  HermesManagedFeature,
  HermesManagementAdapter,
  HermesManagementCapabilities,
  HermesProfileSummary,
} from "./managementAdapter.js";

export interface RemoteHermesManagementAdapterOptions {
  rpc: HarnessRpcClient;
  route: HarnessRpcRoute;
  profileId: string;
}

/**
 * Narrow management projection for a separately enrolled Assistant host.
 * It never opens the target's Hermes loopback API; every operation remains a
 * revisioned `assistant.harness.v1` command executed by the target owner.
 */
export class RemoteHermesManagementAdapter implements HermesManagementAdapter {
  constructor(private readonly options: RemoteHermesManagementAdapterOptions) {}

  async capabilities(): Promise<HermesManagementCapabilities> {
    const harness = (await this.harnesses()).find((item) => item.harnessId === this.options.route.harnessId);
    if (!harness) throw new Error("Remote Hermes harness is unavailable.");
    const features = new Set(harness.features);
    return {
      version: harness.hermesVersion ?? "unknown",
      acp: features.has("chat"),
      profiles: true,
      jobsApi: features.has("jobs"),
      jobsSurface: features.has("jobs") ? "api-server" : "unavailable",
      wakeWord: features.has("wake_word"),
      voiceMode: features.has("voice_mode"),
      computerUse: features.has("computer_use"),
      localModels: features.has("local_model"),
      unsupportedReasons: {},
    };
  }

  async harnesses(): Promise<HarnessDescriptor[]> {
    const payload = await this.request({ action: "fleet.list" });
    return Array.isArray(payload) ? payload.map((value) => harnessDescriptorSchema.parse(value)) : [];
  }

  async listProfiles(): Promise<HermesProfileSummary[]> {
    return (await this.harnesses())
      .filter((harness) => harness.hostDeviceId === this.options.route.targetDeviceId)
      .map((harness) => ({
        profileId: harness.profileId,
        displayName: harness.displayName,
        active: harness.status === "ready" || harness.status === "busy",
        gatewayRunning: harness.status === "ready" || harness.status === "busy",
        model: harness.modelLabel,
      }));
  }
  async createProfile(
    profileId: string,
    displayName: string,
    options?: { sourceProfileId?: string; template?: "general" | "research" | "coding" | "vision" },
  ): Promise<HermesProfileSummary> {
    return profileSummary(await this.request({ action: "profile.create", profileId, displayName, ...options }));
  }

  async readEditableProfile(profileId: string) {
    this.requireProfile(profileId);
    return harnessEditableProfileSchema.parse(await this.request({ action: "profile.read", profileId }));
  }

  async updateProfile(profileId: string, expectedProfileRevision: string, patch: HarnessProfilePatch) {
    this.requireProfile(profileId);
    return harnessEditableProfileSchema.parse(await this.request({
      action: "profile.update", profileId, expectedProfileRevision, patch,
    }));
  }

  async deleteProfile(profileId: string, expectedProfileRevision: string, confirmation: string): Promise<void> {
    this.requireProfile(profileId);
    await this.request({ action: "profile.delete", profileId, expectedProfileRevision, confirmation });
  }
  async startProfile(profileId: string): Promise<HermesProfileSummary> {
    return profileSummary(await this.request({ action: "profile.start", profileId }));
  }
  async stopProfile(profileId: string): Promise<HermesProfileSummary> {
    return profileSummary(await this.request({ action: "profile.stop", profileId }));
  }

  async listJobs(profileId: string): Promise<HermesJob[]> {
    this.requireProfile(profileId);
    const payload = await this.request({ action: "jobs.list" });
    if (!Array.isArray(payload)) throw new Error("Remote Hermes host returned an invalid job list.");
    return payload.map((value) => hermesJobSchema.parse(value));
  }

  async getJob(profileId: string, jobId: string): Promise<HermesJob> {
    this.requireProfile(profileId);
    return hermesJobSchema.parse(await this.request({ action: "jobs.get", jobId }));
  }

  async createJob(profileId: string, draft: HermesJobDraft): Promise<HermesJob> {
    this.requireProfile(profileId);
    const operationId = draft.idempotencyKey ? boundedOperationId(draft.idempotencyKey) : undefined;
    return hermesJobSchema.parse(await this.request({
      action: "jobs.create",
      draftId: operationId ?? `draft-${crypto.randomUUID()}`,
      name: draft.name,
      prompt: draft.prompt,
      schedule: { kind: "cron", expression: draft.schedule, timezone: draft.timezone },
      enabled: draft.enabled ?? true,
    }, operationId));
  }

  async updateJob(
    profileId: string,
    jobId: string,
    expectedRevision: number,
    patch: Partial<HermesJobDraft>,
  ): Promise<HermesJob> {
    this.requireProfile(profileId);
    const schedule = patch.schedule
      ? { kind: "cron" as const, expression: patch.schedule, timezone: patch.timezone }
      : undefined;
    return hermesJobSchema.parse(await this.request({
      action: "jobs.update",
      jobId,
      expectedRevision,
      patch: {
        name: patch.name,
        prompt: patch.prompt,
        schedule,
        enabled: patch.enabled,
      },
    }));
  }

  async deleteJob(profileId: string, jobId: string, expectedRevision: number): Promise<void> {
    this.requireProfile(profileId);
    await this.request({ action: "jobs.delete", jobId, expectedRevision });
  }

  async pauseJob(profileId: string, jobId: string, expectedRevision: number): Promise<HermesJob> {
    return this.jobMutation(profileId, "jobs.pause", jobId, expectedRevision);
  }

  async resumeJob(profileId: string, jobId: string, expectedRevision: number): Promise<HermesJob> {
    return this.jobMutation(profileId, "jobs.resume", jobId, expectedRevision);
  }

  async runJob(profileId: string, jobId: string, expectedRevision: number): Promise<HermesJob> {
    return this.jobMutation(profileId, "jobs.run", jobId, expectedRevision);
  }

  async featureStatus(profileId: string): Promise<HermesFeatureStatus[]> {
    this.requireProfile(profileId);
    const payload = await this.request({ action: "features.status" });
    if (!Array.isArray(payload)) throw new Error("Remote Hermes host returned invalid feature status.");
    return payload.map(featureStatus);
  }
  async configureFeature(
    profileId: string,
    feature: HermesManagedFeature,
    configuration: Record<string, unknown>,
  ): Promise<HermesFeatureStatus> {
    this.requireProfile(profileId);
    return featureStatus(await this.request({ action: "features.configure", feature, configuration }));
  }
  async modelStatus(profileId: string): Promise<HermesLocalModelStatus> {
    this.requireProfile(profileId);
    return harnessModelStatusSchema.parse(await this.request({ action: "model.status" }));
  }
  async configureModel(profileId: string, connectionId: string, model: string, expectedProfileRevision: string): Promise<HermesLocalModelStatus> {
    this.requireProfile(profileId);
    return harnessModelStatusSchema.parse(await this.request({ action: "model.configure", connectionId, model, expectedProfileRevision }));
  }

  async modelCatalog(profileId: string): Promise<DeviceModelCatalog> {
    this.requireProfile(profileId);
    return deviceModelCatalogSchema.parse(await this.request({ action: "model.catalog" }));
  }
  async assignModelPurpose(profileId: string, purpose: AssistantModelPurpose, reference: HermesModelReference): Promise<DeviceModelCatalog> {
    this.requireProfile(profileId);
    return deviceModelCatalogSchema.parse(await this.request({ action: "model.assign", purpose, reference }));
  }

  async executeRoleTurn(
    profileId: string,
    prompt: string,
    modelOverride?: HermesModelReference,
    options?: { idempotencyKey?: string; timeoutMs?: number },
  ): Promise<RoleExecuteResult> {
    this.requireProfile(profileId);
    const operationId = options?.idempotencyKey ? boundedOperationId(options.idempotencyKey) : undefined;
    const payload = await this.request(
      {
        action: "role.execute",
        profileId,
        prompt,
        ...(modelOverride ? { modelOverride } : {}),
      },
      operationId,
      options?.timeoutMs ?? 180_000,
    );
    return roleExecuteResultSchema.parse(payload);
  }

  private async jobMutation(
    profileId: string,
    action: "jobs.pause" | "jobs.resume" | "jobs.run",
    jobId: string,
    expectedRevision: number,
  ): Promise<HermesJob> {
    this.requireProfile(profileId);
    return hermesJobSchema.parse(await this.request({ action, jobId, expectedRevision }));
  }

  private async request(
    input: Record<string, unknown> & { action: HarnessCommand["action"] },
    operationId?: string,
    timeoutMs?: number,
  ): Promise<unknown> {
    return (await this.options.rpc.request(this.options.route, input, operationId, timeoutMs)).payload;
  }

  private requireProfile(profileId: string): void {
    if (profileId !== this.options.profileId) throw new Error("Remote Hermes request targets another profile.");
  }
}

function profileSummary(value: unknown): HermesProfileSummary {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Remote Hermes host returned an invalid profile.");
  const item = value as Record<string, unknown>;
  if (typeof item.profileId !== "string" || !item.profileId) throw new Error("Remote Hermes profile id is missing.");
  return {
    profileId: item.profileId,
    displayName: typeof item.displayName === "string" ? item.displayName : item.profileId,
    active: item.active === true || item.gatewayRunning === true,
    description: typeof item.description === "string" ? item.description : undefined,
    gatewayRunning: item.gatewayRunning === true,
    model: typeof item.model === "string" ? item.model : undefined,
  };
}

function featureStatus(value: unknown): HermesFeatureStatus {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Remote Hermes host returned invalid feature status.");
  const item = value as Record<string, unknown>;
  if (item.feature !== "wake_word" && item.feature !== "voice_mode" && item.feature !== "computer_use") {
    throw new Error("Remote Hermes host returned an unknown feature.");
  }
  return {
    feature: item.feature,
    supported: item.supported === true,
    configured: item.configured === true,
    running: typeof item.running === "boolean" ? item.running : undefined,
    reason: typeof item.reason === "string" ? item.reason : undefined,
    configuration: item.configuration && typeof item.configuration === "object" && !Array.isArray(item.configuration)
      ? structuredClone(item.configuration as Record<string, unknown>) : undefined,
  };
}

function boundedOperationId(value: string): string {
  const normalized = `remote-${value}`.replace(/[^A-Za-z0-9._:-]/g, "-").slice(0, 128);
  if (!normalized) throw new Error("Remote Hermes operation id is invalid.");
  return normalized;
}
