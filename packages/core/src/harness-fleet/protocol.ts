import { z } from "zod";
import {
  authorityEpochSchema,
  commandIdSchema,
  cursorSchema,
  deviceIdSchema,
  eventIdSchema,
  harnessIdSchema,
  jobIdSchema,
  messageIdSchema,
  migrationIdSchema,
  profileIdSchema,
  revisionSchema,
  runIdSchema,
} from "./identities.js";
import { hermesModelReferenceSchema } from "./assistantRoles.js";
import { localModelEnvelopeSchema, modelPurposeSchema } from "./modelCatalog.js";

export const ASSISTANT_HARNESS_CHANNEL_ID = "assistant.harness.v1";
export const ASSISTANT_HARNESS_PROTOCOL_VERSION = 1;
export const ASSISTANT_HARNESS_MAX_FRAME_BYTES = 256 * 1024;
export const ASSISTANT_HARNESS_MAX_TEXT_BYTES = 64 * 1024;

const isoDate = z.string().datetime({ offset: true });
const shortText = z.string().trim().min(1).max(512);
const promptText = z.string().trim().min(1).max(ASSISTANT_HARNESS_MAX_TEXT_BYTES);
const jsonValue: z.ZodType<unknown> = z.json();

/**
 * Converts adapter/domain values into the exact JSON value accepted on the
 * harness wire. Optional TypeScript properties frequently exist as explicit
 * `undefined` after object spreads, but `undefined` is not a JSON value. Keep
 * the wire schema strict and normalize only at the application boundary.
 */
export function normalizeHarnessJson(value: unknown): unknown {
  const serialized = JSON.stringify(value);
  if (serialized === undefined) throw new Error("Harness payload must be JSON-serializable.");
  return jsonValue.parse(JSON.parse(serialized));
}

export const harnessFeatureSchema = z.enum([
  "chat", "jobs", "wake_word", "voice_mode", "computer_use", "memory", "skills", "local_model", "a2a_delegate",
]);
export const harnessLifecycleSchema = z.enum(["installing", "configuring", "ready", "busy", "degraded", "offline", "stopped"]);
export const harnessAckActionSchema = z.enum([
  "fleet.list", "profile.read", "profile.create", "profile.update", "profile.delete", "profile.start", "profile.stop", "jobs.list", "jobs.get",
  "jobs.create", "jobs.update", "jobs.delete", "jobs.pause", "jobs.resume", "jobs.run",
  "jobs.migrate",
  "features.status", "features.configure", "model.status", "model.configure",
  "model.catalog", "model.assign", "role.execute", "device.settings",
  "device.runtimes.read", "device.runtimes.mutate", "device.runtimes.setupModel", "device.runtimes.removeModel",
  "device.runtimes.retrySetup", "device.runtimes.updateManaged", "device.runtimes.manageModels",
]);

/** Nonsecret result returned by a host after executing one `role.execute` turn. */
export const roleExecuteResultSchema = z.object({
  profileId: profileIdSchema,
  hostDeviceId: deviceIdSchema,
  modelUsed: hermesModelReferenceSchema,
  replyText: z.string().max(ASSISTANT_HARNESS_MAX_TEXT_BYTES),
  latencyMs: z.number().nonnegative(),
  servedContextTokens: z.number().int().positive().optional(),
}).strict();
export type RoleExecuteResult = z.infer<typeof roleExecuteResultSchema>;

/** Share of a computer's GPU (or unified) memory local models may use. Never 100%. */
export const maxVramPercentSchema = z.number().int().min(25).max(95);

/** Nonsecret picture of one computer: probed engines, installed models, hardware, and the voice engine. */
export const deviceSettingsResultSchema = z.object({
  engines: z.array(z.object({
    kind: z.string().max(32),
    name: z.string().max(64),
    endpoint: z.string().max(200),
    models: z.array(z.string().max(160)).max(64),
  }).strict()).max(8),
  installedModels: z.array(z.string().max(160)).max(64),
  hardware: z.object({
    ramBytes: z.number().int().nonnegative().nullable(),
    vramBytes: z.number().int().nonnegative().nullable(),
    gpu: z.string().max(160).nullable(),
    memoryKind: z.enum(["host", "dedicated", "unified"]).optional(),
    arch: z.string().max(32).optional(),
    /** macOS version, Windows build or Linux release: what engine support depends on. */
    osVersion: z.string().max(64).optional(),
    /** NVIDIA driver and CUDA version. */
    gpuDriver: z.string().max(96).optional(),
  }).strict(),
  envelopes: z.array(localModelEnvelopeSchema).max(64).optional(),
  voiceModel: z.enum(["pocket", "omnivoice"]),
  /** Host-wide GPU memory cap for local models. Missing means the 75% default. */
  maxVramPercent: maxVramPercentSchema.optional(),
}).strict();
export type DeviceSettingsResult = z.infer<typeof deviceSettingsResultSchema>;

const runtimeNameSchema = z.enum(["hermes", "ollama", "opencode"]);
const runtimeText = z.string().max(512);
const runtimeCount = z.number().int().nonnegative();
const runtimeSelectionSchema = z.discriminatedUnion("ownership", [
  z.object({ ownership: z.literal("managed") }).strict(),
  z.object({ ownership: z.literal("existing"), executable: z.string().min(1).max(4096) }).strict(),
]);

// Host diagnostics must be curated before publication. These checks also
// catch credential-shaped values accidentally placed in display fields.
function containsRuntimeCredential(value: unknown): boolean {
  if (typeof value === "string") {
    return /bearer |api_key=|apikey=|api-key=|token=|password=|secret=|private key-----/i.test(value)
      || value.split(/[^A-Za-z0-9_-]/).some(word => /^(?:sk-|ghp_|github_pat_|xoxb_|AIza)[A-Za-z0-9_-]{16,}$/.test(word));
  }
  return value !== null && typeof value === "object" && Object.values(value).some(containsRuntimeCredential);
}

export const deviceRuntimeDownloadProgressSchema = z.object({
  kind: z.enum(["model", "component"]),
  model: shortText.optional(),
  component: shortText.optional(),
  phase: z.enum(["starting", "downloading", "verifying", "ready", "error"]),
  status: runtimeText,
  digest: runtimeText.nullish(),
  completed: runtimeCount.nullish(),
  total: runtimeCount.nullish(),
  error: runtimeText.optional(),
  updatedAt: isoDate,
}).strict().refine(value => !containsRuntimeCredential(value), "Download progress contains credential material.");

export const deviceRuntimeInstallationSchema = z.object({
  runtime: runtimeNameSchema,
  dataHome: z.string().max(4096),
  selected: runtimeSelectionSchema.nullable(),
  candidates: z.array(runtimeSelectionSchema).max(16),
}).strict().refine(value => !containsRuntimeCredential(value), "Runtime installation contains credential material.");

export const deviceRuntimeSetupSummarySchema = z.object({
  state: z.enum(["idle", "running", "error", "ready"]),
  stage: runtimeText,
  message: runtimeText,
  model: runtimeText.nullable(),
  automaticModel: z.boolean(),
  completedStages: z.array(runtimeText).max(32),
  findings: z.array(runtimeText).max(32),
  doctor: z.object({
    version: runtimeCount,
    checkedAt: runtimeCount.nullish(),
    configurationMigrationIncomplete: z.boolean().optional(),
    profiles: z.array(z.object({
      profile: runtimeText,
      status: z.enum(["healthy", "advisory", "error", "unavailable"]),
      hermesVersion: runtimeText.nullish(),
      nativeExitCode: z.number().int().nullish(),
      checks: z.array(z.object({
        index: runtimeCount,
        checkId: runtimeText.optional(),
        label: runtimeText.optional(),
        status: runtimeText,
        issues: runtimeCount,
        manualIssues: runtimeCount,
        warnings: runtimeCount,
        failures: runtimeCount,
      }).strict()).max(128),
    }).strict()).max(16),
  }).strict().nullish(),
}).strict()
  .refine(runtimeSnapshotFits, "Setup summary is too large.")
  .refine(value => !containsRuntimeCredential(value), "Setup summary contains credential material.");

// Leave space for the harness envelope and replicated log metadata.
export const DEVICE_RUNTIME_SNAPSHOT_MAX_BYTES = 192 * 1024;
const deviceRuntimeSnapshotObject = deviceSettingsResultSchema.extend({
  deviceId: deviceIdSchema,
  updatedAt: isoDate,
  engines: z.array(deviceSettingsResultSchema.shape.engines.element.extend({
    endpoint: z.string().max(200).refine((endpoint) => {
      if (!endpoint) return true;
      try {
        const url = new URL(endpoint);
        return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password
          && !/[?#]/.test(endpoint) && url.pathname === "/";
      } catch {
        return false;
      }
    }, "Expected a credential-free HTTP origin."),
  })).max(8),
  ollama: z.object({
    provider: runtimeText,
    installed: z.boolean(),
    serverReachable: z.boolean(),
    version: runtimeText.nullish(),
    models: z.array(runtimeText).max(64),
    recommendedModel: runtimeText.optional(),
    selectedModel: runtimeText.optional(),
    status: runtimeText,
    systemMemoryGb: z.number().nonnegative().nullish(),
    availableStorageBytes: runtimeCount.nullish(),
  }).strict().nullable(),
  keepModelReady: z.boolean(),
  inferenceHostingEnabled: z.boolean(),
  installations: z.array(deviceRuntimeInstallationSchema).max(3),
  backgroundService: z.object({
    supported: z.boolean(), enabled: z.boolean(), running: z.boolean(), ready: z.boolean(),
  }).strict().nullable(),
  setup: deviceRuntimeSetupSummarySchema.nullable(),
  canManageRuntimes: z.boolean(),
}).strict();

function runtimeSnapshotFits(value: unknown): boolean {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength <= DEVICE_RUNTIME_SNAPSHOT_MAX_BYTES;
}

/** Where the desktop character may be; every desktop derives the one place she is from these. */
export const characterStateSchema = z.object({
  /** This computer can show her and has her turned on. */
  shown: z.boolean(),
  /** When the person last used Avatar here, in milliseconds. */
  activeAt: runtimeCount,
  /** Computer use is running on this computer. */
  working: z.boolean(),
}).strict();
export type CharacterState = z.infer<typeof characterStateSchema>;
// Saved only: a peer on an older build rejects a live snapshot with a field it does not know.
const deviceRuntimeStateObject = deviceRuntimeSnapshotObject.extend({ character: characterStateSchema.optional() });

/** Every top-level field this build's runtime state carries. */
export const DEVICE_RUNTIME_STATE_FIELDS: ReadonlySet<string> = new Set(Object.keys(deviceRuntimeStateObject.shape));

/** Last known settings only. Live progress is never written to the replicated log. */
export const deviceRuntimeStateSchema = deviceRuntimeStateObject
  .refine(runtimeSnapshotFits, "Runtime state is too large.")
  .refine(value => !containsRuntimeCredential(value), "Runtime state contains credential material.");
export const deviceRuntimeSnapshotSchema = deviceRuntimeSnapshotObject.extend({
  activeDownload: deviceRuntimeDownloadProgressSchema.nullish(),
}).strict()
  .refine(runtimeSnapshotFits, "Runtime snapshot is too large.")
  .refine(value => !containsRuntimeCredential(value), "Runtime snapshot contains credential material.");

const deviceRuntimeMutationObject = z.object({
  keepModelReady: z.boolean().optional(),
  voiceModel: deviceSettingsResultSchema.shape.voiceModel.optional(),
  backgroundServiceEnabled: z.boolean().optional(),
  selectInstallation: z.object({ runtime: runtimeNameSchema, selection: runtimeSelectionSchema }).strict().optional(),
  maxVramPercent: maxVramPercentSchema.optional(),
  inferenceHostingEnabled: z.boolean().optional(),
}).strict();
export const deviceRuntimeMutationSchema = deviceRuntimeMutationObject.refine(
  (mutation) => Object.values(mutation).some((value) => value !== undefined),
  "At least one runtime setting is required.",
);
export const deviceRuntimeSetupModelResultSchema = z.object({
  started: z.boolean(),
  alreadyRunning: z.boolean().optional(),
  model: shortText,
  snapshot: deviceRuntimeSnapshotSchema.optional(),
}).strict();
export const deviceRuntimeRemoveModelResultSchema = z.object({
  removed: z.array(z.string().max(160)).max(16),
  snapshot: deviceRuntimeSnapshotSchema,
}).strict();
export const deviceRuntimeRetrySetupResultSchema = z.object({
  started: z.boolean(), setup: deviceRuntimeSetupSummarySchema.optional(),
}).strict();
export const deviceRuntimeUpdateManagedResultSchema = z.object({
  message: runtimeText, snapshot: deviceRuntimeSnapshotSchema,
}).strict().refine(value => !containsRuntimeCredential(value.message), "Update message contains credential material.");
export const deviceRuntimeEventPayloadSchema = z.discriminatedUnion("event", [
  z.object({ event: z.literal("device.runtimes.changed"), payload: deviceRuntimeSnapshotSchema }).strict(),
  z.object({ event: z.literal("device.download.progress"), payload: deviceRuntimeDownloadProgressSchema }).strict(),
]);

export type DeviceRuntimeDownloadProgress = z.infer<typeof deviceRuntimeDownloadProgressSchema>;
export type DeviceRuntimeInstallation = z.infer<typeof deviceRuntimeInstallationSchema>;
export type DeviceRuntimeSetupSummary = z.infer<typeof deviceRuntimeSetupSummarySchema>;
export type DeviceRuntimeSnapshot = z.infer<typeof deviceRuntimeSnapshotSchema>;
export type DeviceRuntimeMutation = z.infer<typeof deviceRuntimeMutationSchema>;
export type DeviceRuntimeSetupModelResult = z.infer<typeof deviceRuntimeSetupModelResultSchema>;
export type DeviceRuntimeRemoveModelResult = z.infer<typeof deviceRuntimeRemoveModelResultSchema>;
export type DeviceRuntimeRetrySetupResult = z.infer<typeof deviceRuntimeRetrySetupResultSchema>;
export type DeviceRuntimeUpdateManagedResult = z.infer<typeof deviceRuntimeUpdateManagedResultSchema>;
export type DeviceRuntimeEventPayload = z.infer<typeof deviceRuntimeEventPayloadSchema>;

const profileRevisionSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const profileFields = {
  displayName: z.string().trim().min(1).max(128),
  description: z.string().max(2000),
  instructions: z.string().max(60 * 1024).refine(
    (value) => new TextEncoder().encode(value).length <= 60 * 1024,
    "Profile instructions exceed 60 KiB.",
  ),
};

export const harnessProfilePatchSchema = z.object(profileFields).partial().strict().refine(
  (value) => Object.values(value).some((field) => field !== undefined),
  "A profile update cannot be empty.",
);
export const harnessEditableProfileSchema = z.object({
  ...profileFields,
  profileId: profileIdSchema,
  revision: profileRevisionSchema,
  model: z.preprocess((value) => value === "" ? undefined : value, shortText.nullish()),
  provider: z.preprocess((value) => value === "" ? undefined : value, shortText.nullish()),
  protected: z.boolean(),
  gatewayRunning: z.boolean(),
  // Hermes adds this only when the profile's provider has a known sign-in state.
  providerHealth: z.enum(["signed_in", "expired", "not_configured", "configured", "disconnected", "unknown"]).optional(),
}).strict();
export type HarnessProfilePatch = z.infer<typeof harnessProfilePatchSchema>;
export type HarnessEditableProfile = z.infer<typeof harnessEditableProfileSchema>;

export const harnessDescriptorSchema = z.object({
  harnessId: harnessIdSchema,
  profileId: profileIdSchema,
  hostDeviceId: deviceIdSchema,
  authorityEpoch: authorityEpochSchema,
  displayName: shortText,
  status: harnessLifecycleSchema,
  features: z.array(harnessFeatureSchema).max(32),
  hermesVersion: z.string().trim().max(64).optional(),
  modelLabel: z.string().trim().max(128).optional(),
  description: profileFields.description.optional(),
  protected: z.boolean().optional(),
  provider: shortText.optional(),
  selectedModel: shortText.optional(),
  availableModels: z.array(shortText).max(256).optional(),
  revision: revisionSchema,
  updatedAt: isoDate,
}).strict();

export const profileModelReferenceSchema = z.object({ connectionId: shortText, model: shortText }).strict();
export const harnessModelStatusSchema = z.object({
  supported: z.boolean(),
  selection: profileModelReferenceSchema.optional(),
  connections: z.array(z.object({ id: shortText, name: shortText, models: z.array(shortText), allowsExactModel: z.boolean().optional() }).strict()).optional(),
  profileRevision: profileRevisionSchema.optional(),
  provider: shortText,
  selectedModel: shortText.optional(),
  // Native hardware qualification returns an empty string when nothing fits.
  recommendedModel: z.preprocess(value => value === "" ? undefined : value, shortText.optional()),
  availableModels: z.array(shortText).max(256),
  systemMemoryGb: z.number().nonnegative().optional(),
  reason: z.string().max(2048).optional(),
}).strict();
export type HarnessModelStatus = z.infer<typeof harnessModelStatusSchema>;

const scheduleSchema = z.object({
  kind: z.enum(["cron", "interval", "once"]),
  expression: z.string().trim().min(1).max(256),
  timezone: z.string().trim().min(1).max(128).optional(),
}).strict();

export const hermesJobSchema = z.object({
  jobId: jobIdSchema,
  harnessId: harnessIdSchema,
  name: shortText,
  // Hermes also permits skill-only and script-only jobs. Keep their prompt
  // empty instead of losing the entire task list during projection.
  prompt: z.string().trim().max(ASSISTANT_HARNESS_MAX_TEXT_BYTES),
  skills: z.array(shortText).max(32).optional(),
  script: z.string().trim().min(1).max(2048).optional(),
  noAgent: z.boolean().optional(),
  schedule: scheduleSchema,
  enabled: z.boolean(),
  revision: revisionSchema,
  createdAt: isoDate,
  updatedAt: isoDate,
  nextRunAt: isoDate.optional(),
  lastRunAt: isoDate.optional(),
}).strict();

export const jobMigrationStateSchema = z.enum([
  "requested",
  "source_paused",
  "target_prepared",
  "committed",
  "rolling_back",
  "rolled_back",
  "failed",
]);

export const jobMigrationSchema = z.object({
  migrationId: migrationIdSchema,
  sourceHarnessId: harnessIdSchema,
  sourceProfileId: profileIdSchema,
  sourceJobId: jobIdSchema,
  targetHarnessId: harnessIdSchema,
  targetHostDeviceId: deviceIdSchema,
  targetProfileId: profileIdSchema,
  targetAuthorityEpoch: authorityEpochSchema,
  state: jobMigrationStateSchema,
  revision: revisionSchema,
  sourceJob: hermesJobSchema,
  pausedSourceRevision: revisionSchema.optional(),
  targetJobId: jobIdSchema.optional(),
  targetJobRevision: revisionSchema.optional(),
  failureCode: shortText.optional(),
  resumeFrom: z.enum(["requested", "source_paused", "target_prepared", "rolling_back"]).optional(),
  createdAt: isoDate,
  updatedAt: isoDate,
}).strict();

const commandBase = {
  commandId: commandIdSchema,
  expectedAuthorityEpoch: authorityEpochSchema,
  expectedRevision: revisionSchema.optional(),
};
export const harnessCommandSchema = z.discriminatedUnion("action", [
  z.object({ ...commandBase, action: z.literal("fleet.list") }).strict(),
  z.object({
    ...commandBase, action: z.literal("profile.create"), profileId: profileIdSchema, displayName: shortText,
    sourceProfileId: profileIdSchema.optional(),
    template: z.enum(["general", "research", "coding", "vision"]).optional(),
  }).strict(),
  z.object({ ...commandBase, action: z.literal("profile.read"), profileId: profileIdSchema }).strict(),
  z.object({
    ...commandBase, action: z.literal("profile.update"), profileId: profileIdSchema,
    expectedProfileRevision: profileRevisionSchema, patch: harnessProfilePatchSchema,
  }).strict(),
  z.object({
    ...commandBase, action: z.literal("profile.delete"), profileId: profileIdSchema,
    expectedProfileRevision: profileRevisionSchema, confirmation: profileIdSchema,
  }).strict(),
  z.object({ ...commandBase, action: z.literal("profile.start"), profileId: profileIdSchema }).strict(),
  z.object({ ...commandBase, action: z.literal("profile.stop"), profileId: profileIdSchema }).strict(),
  z.object({ ...commandBase, action: z.literal("jobs.list"), afterCursor: cursorSchema.optional() }).strict(),
  z.object({ ...commandBase, action: z.literal("jobs.get"), jobId: jobIdSchema }).strict(),
  z.object({
    ...commandBase, action: z.literal("jobs.create"), draftId: jobIdSchema, name: shortText,
    prompt: promptText, schedule: scheduleSchema, enabled: z.boolean().default(true),
  }).strict(),
  z.object({
    ...commandBase, action: z.literal("jobs.update"), jobId: jobIdSchema,
    patch: z.object({
      name: shortText.optional(), prompt: promptText.optional(), schedule: scheduleSchema.optional(), enabled: z.boolean().optional(),
    }).strict().refine((value) => Object.keys(value).length > 0, "A job update cannot be empty."),
  }).strict(),
  z.object({ ...commandBase, action: z.literal("jobs.delete"), jobId: jobIdSchema }).strict(),
  z.object({ ...commandBase, action: z.literal("jobs.pause"), jobId: jobIdSchema }).strict(),
  z.object({ ...commandBase, action: z.literal("jobs.resume"), jobId: jobIdSchema }).strict(),
  z.object({ ...commandBase, action: z.literal("jobs.run"), jobId: jobIdSchema }).strict(),
  z.object({
    ...commandBase,
    action: z.literal("jobs.migrate"),
    migrationId: migrationIdSchema,
    jobId: jobIdSchema,
    targetHarnessId: harnessIdSchema,
    targetHostDeviceId: deviceIdSchema,
    targetProfileId: profileIdSchema,
    targetAuthorityEpoch: authorityEpochSchema,
  }).strict(),
  z.object({ ...commandBase, action: z.literal("features.status") }).strict(),
  z.object({
    ...commandBase, action: z.literal("features.configure"),
    feature: z.enum(["wake_word", "voice_mode", "computer_use"]), configuration: jsonValue,
  }).strict(),
  z.object({ ...commandBase, action: z.literal("model.status") }).strict(),
  z.object({ ...commandBase, action: z.literal("model.configure"), connectionId: shortText, model: shortText, expectedProfileRevision: profileRevisionSchema }).strict(),
  // Read-only nonsecret catalog of this device's Hermes connections/models.
  z.object({ ...commandBase, action: z.literal("model.catalog") }).strict(),
  // Hermes-validated per-purpose assignment on the target device.
  z.object({ ...commandBase, action: z.literal("model.assign"), purpose: modelPurposeSchema, reference: hermesModelReferenceSchema }).strict(),
  // Idempotent cross-device role execution on a specific Hermes profile. Carried
  // on the OpenRTC E2EE peer channel; the host binds senderDeviceId to the
  // authenticated link and authorizes the enrolled sender, so no per-command
  // signature is needed.
  z.object({
    ...commandBase,
    action: z.literal("device.settings"),
    voiceModel: z.enum(["pocket", "omnivoice"]).optional(),
  }).strict(),
  z.object({ ...commandBase, action: z.literal("device.runtimes.read") }).strict(),
  deviceRuntimeMutationObject.extend({ ...commandBase, action: z.literal("device.runtimes.mutate") }).strict()
    .refine(({ keepModelReady, voiceModel, backgroundServiceEnabled, selectInstallation, maxVramPercent, inferenceHostingEnabled }) =>
      [keepModelReady, voiceModel, backgroundServiceEnabled, selectInstallation, maxVramPercent, inferenceHostingEnabled].some((value) => value !== undefined),
    "At least one runtime setting is required."),
  z.object({ ...commandBase, action: z.literal("device.runtimes.setupModel"), model: shortText }).strict(),
  z.object({ ...commandBase, action: z.literal("device.runtimes.removeModel"), model: shortText }).strict(),
  z.object({ ...commandBase, action: z.literal("device.runtimes.retrySetup") }).strict(),
  z.object({ ...commandBase, action: z.literal("device.runtimes.updateManaged") }).strict(),
  z.object({ ...commandBase, action: z.literal("device.runtimes.manageModels"), command: jsonValue }).strict(),
  z.object({
    ...commandBase,
    action: z.literal("role.execute"),
    profileId: profileIdSchema,
    prompt: z.string().trim().min(1).max(32_000),
    modelOverride: hermesModelReferenceSchema.optional(),
  }).strict(),
]);

const envelopeBase = {
  protocolVersion: z.literal(ASSISTANT_HARNESS_PROTOCOL_VERSION),
  messageId: messageIdSchema,
  senderDeviceId: deviceIdSchema,
  targetDeviceId: deviceIdSchema,
  harnessId: harnessIdSchema,
  authorityEpoch: authorityEpochSchema,
  issuedAt: isoDate,
  expiresAt: isoDate,
};
export const harnessCommandEnvelopeSchema = z.object({
  ...envelopeBase, type: z.literal("command"), command: harnessCommandSchema,
}).strict().superRefine((value, context) => {
  if (value.command.expectedAuthorityEpoch !== value.authorityEpoch) {
    context.addIssue({ code: "custom", path: ["command", "expectedAuthorityEpoch"], message: "Command authority must match its envelope." });
  }
  if (Date.parse(value.expiresAt) <= Date.parse(value.issuedAt)) {
    context.addIssue({ code: "custom", path: ["expiresAt"], message: "Command expiry must be after issue time." });
  }
  if (value.command.action === "jobs.migrate" && value.command.targetHarnessId === value.harnessId) {
    context.addIssue({ code: "custom", path: ["command", "targetHarnessId"], message: "Job migration requires a different target harness." });
  }
});
export const harnessResultEnvelopeSchema = z.object({
  ...envelopeBase, type: z.literal("result"), commandId: commandIdSchema,
  action: harnessAckActionSchema.optional(),
  status: z.enum(["accepted", "completed", "rejected", "conflict", "expired", "revoked", "error"]),
  canonicalRevision: revisionSchema.optional(), cursor: cursorSchema.optional(), payload: jsonValue.optional(),
  error: z.object({ code: shortText, message: z.string().trim().min(1).max(2048) }).strict().optional(),
}).strict().superRefine(assertEnvelopeExpiry);
export const harnessEventEnvelopeSchema = z.object({
  ...envelopeBase, type: z.literal("event"), eventId: eventIdSchema,
  event: z.enum(["fleet.changed", "fleet.removed", "job.changed", "job.deleted", "job.migration.changed", "run.started", "run.progress", "run.completed", "run.failed", "permission.requested", "feature.changed", "device.runtimes.changed", "device.download.progress"]),
  sequence: z.number().int().nonnegative(), cursor: cursorSchema, jobId: jobIdSchema.optional(), runId: runIdSchema.optional(), payload: jsonValue.optional(),
}).strict().superRefine((value, context) => {
  assertEnvelopeExpiry(value, context);
  if (value.event !== "device.runtimes.changed" && value.event !== "device.download.progress") return;
  const parsed = deviceRuntimeEventPayloadSchema.safeParse({ event: value.event, payload: value.payload });
  if (!parsed.success || (parsed.data.event === "device.runtimes.changed" && parsed.data.payload.deviceId !== value.senderDeviceId)) {
    context.addIssue({ code: "custom", path: ["payload"], message: "Invalid device runtime event payload." });
  }
});
export const harnessAckEnvelopeSchema = z.object({
  ...envelopeBase, type: z.literal("ack"), ackedMessageId: messageIdSchema,
  commandId: commandIdSchema, action: harnessAckActionSchema, outcome: z.enum(["accepted", "duplicate", "rejected"]),
}).strict().superRefine(assertEnvelopeExpiry);
export const harnessWireMessageSchema = z.union([
  harnessCommandEnvelopeSchema, harnessResultEnvelopeSchema, harnessEventEnvelopeSchema, harnessAckEnvelopeSchema,
]);

export type HarnessDescriptor = z.infer<typeof harnessDescriptorSchema>;
export type HermesJob = z.infer<typeof hermesJobSchema>;
export function hermesJobHasNonPromptSource(job: HermesJob): boolean {
  return Boolean(job.script || job.skills?.length);
}
export type JobMigration = z.infer<typeof jobMigrationSchema>;
export type JobMigrationState = z.infer<typeof jobMigrationStateSchema>;
export type HarnessCommand = z.infer<typeof harnessCommandSchema>;
export type HarnessCommandEnvelope = z.infer<typeof harnessCommandEnvelopeSchema>;
export type HarnessResultEnvelope = z.infer<typeof harnessResultEnvelopeSchema>;
export type HarnessEventEnvelope = z.infer<typeof harnessEventEnvelopeSchema>;
export type HarnessAckEnvelope = z.infer<typeof harnessAckEnvelopeSchema>;
export type HarnessWireMessage = z.infer<typeof harnessWireMessageSchema>;

function assertEnvelopeExpiry(
  value: { issuedAt: string; expiresAt: string },
  context: z.RefinementCtx,
): void {
  if (Date.parse(value.expiresAt) <= Date.parse(value.issuedAt)) {
    context.addIssue({ code: "custom", path: ["expiresAt"], message: "Envelope expiry must be after issue time." });
  }
}

export function parseHarnessWireMessage(value: unknown): HarnessWireMessage { return harnessWireMessageSchema.parse(value); }
export function encodeHarnessWireMessage(value: HarnessWireMessage): Uint8Array {
  const encoded = new TextEncoder().encode(JSON.stringify(parseHarnessWireMessage(value)));
  if (encoded.byteLength > ASSISTANT_HARNESS_MAX_FRAME_BYTES) throw new Error("Assistant harness frame exceeds the size limit.");
  return encoded;
}
export function decodeHarnessWireMessage(value: Uint8Array): HarnessWireMessage {
  if (value.byteLength > ASSISTANT_HARNESS_MAX_FRAME_BYTES) throw new Error("Assistant harness frame exceeds the size limit.");
  return parseHarnessWireMessage(JSON.parse(new TextDecoder().decode(value)));
}
export function encodeHarnessStreamFrame(value: HarnessWireMessage): Uint8Array {
  const payload = encodeHarnessWireMessage(value);
  const frame = new Uint8Array(4 + payload.byteLength);
  new DataView(frame.buffer).setUint32(0, payload.byteLength, false);
  frame.set(payload, 4);
  return frame;
}
export function createHarnessStreamDecoder(
  onMessage: (message: HarnessWireMessage) => void,
  onError: (error: Error) => void = () => undefined,
): (chunk: Uint8Array) => void {
  let buffer = new Uint8Array(0);
  return (chunk) => {
    const combined = new Uint8Array(buffer.byteLength + chunk.byteLength);
    combined.set(buffer);
    combined.set(chunk, buffer.byteLength);
    buffer = combined;
    while (buffer.byteLength >= 4) {
      const length = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength).getUint32(0, false);
      if (length > ASSISTANT_HARNESS_MAX_FRAME_BYTES) {
        buffer = new Uint8Array(0);
        onError(new Error("Assistant harness frame exceeds the size limit."));
        return;
      }
      if (buffer.byteLength < 4 + length) return;
      const payload = buffer.slice(4, 4 + length);
      buffer = buffer.slice(4 + length);
      try { onMessage(decodeHarnessWireMessage(payload)); }
      catch (error) { onError(error instanceof Error ? error : new Error(String(error))); }
    }
  };
}
export type HarnessCommandRejectionStatus = "rejected" | "expired" | "revoked" | "error";

/**
 * A host-side refusal that is answered with a result envelope instead of being
 * dropped, so the controller learns the reason immediately rather than waiting
 * for its RPC timeout.
 */
export class HarnessCommandRejectedError extends Error {
  constructor(
    readonly code: string,
    readonly status: HarnessCommandRejectionStatus,
    message: string,
  ) {
    super(message);
    this.name = "HarnessCommandRejectedError";
  }
}

export function assertHarnessCommandRoute(
  envelope: HarnessCommandEnvelope,
  expected: { receiverDeviceId: string; harnessId: string; authorityEpoch: string; now: Date; revokedSenderIds?: ReadonlySet<string> },
): void {
  if (envelope.targetDeviceId !== expected.receiverDeviceId) throw new HarnessCommandRejectedError("wrong_target_device", "rejected", "Harness command has the wrong target device.");
  if (envelope.harnessId !== expected.harnessId) throw new HarnessCommandRejectedError("unknown_harness", "rejected", "Harness command has the wrong target harness.");
  if (envelope.authorityEpoch !== expected.authorityEpoch) throw new HarnessCommandRejectedError("stale_authority_epoch", "rejected", "Harness command has a stale authority epoch.");
  if (expected.revokedSenderIds?.has(envelope.senderDeviceId)) throw new HarnessCommandRejectedError("sender_revoked", "revoked", "Harness command sender is revoked.");
  if (Date.parse(envelope.expiresAt) <= expected.now.getTime()) throw new HarnessCommandRejectedError("command_expired", "expired", "Harness command has expired.");
}

/**
 * Builds the result envelope a host returns when it refuses a command before
 * running it. It echoes the command's route so the sender's RPC client can
 * correlate it, and carries no authority: it only reports the refusal.
 */
export function createHarnessCommandRejection(
  envelope: HarnessCommandEnvelope,
  options: { hostDeviceId: string; error: unknown; now: Date },
): HarnessResultEnvelope {
  const rejection = options.error instanceof HarnessCommandRejectedError ? options.error : undefined;
  const detail = options.error instanceof Error ? options.error.message.trim() : "";
  return harnessResultEnvelopeSchema.parse({
    protocolVersion: 1,
    type: "result",
    messageId: `message-${crypto.randomUUID()}`,
    senderDeviceId: options.hostDeviceId,
    targetDeviceId: envelope.senderDeviceId,
    harnessId: envelope.harnessId,
    authorityEpoch: envelope.authorityEpoch,
    issuedAt: options.now.toISOString(),
    expiresAt: new Date(options.now.getTime() + 5 * 60_000).toISOString(),
    commandId: envelope.command.commandId,
    action: envelope.command.action,
    status: rejection?.status ?? "error",
    error: {
      code: rejection?.code ?? "host_error",
      message: (detail || "The Hermes host could not run this command.").slice(0, 2048),
    },
  });
}
