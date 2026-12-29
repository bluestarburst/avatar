import type { HarnessModelStatus } from "@assistant/core/harness-fleet";
import type { HarnessDescriptor, HarnessEditableProfile, HermesJob } from "@assistant/core/harness-fleet";
import type {
  AssistantTeamConfiguration,
  HermesModelReference,
  AssistantModelPurpose,
  DeviceModelCatalog,
  HostLocalAllocationEvaluation,
  LocalModelEnvelope,
  LocalEngineMode,
  LoadOptions,
  RoleExecuteResult,
  RoleRoutingConfiguration,
} from "@assistant/core/harness-fleet";

export interface HermesConnection {
  id: string;
  provider: string;
  name: string;
  authentication: "local" | "api_key" | "oauth" | "native";
  configured: boolean;
  /** signed_in/expired/not_configured are preferred; configured/disconnected remain for older hosts. */
  health: "signed_in" | "expired" | "not_configured" | "configured" | "disconnected" | "unknown";
  models: string[];
  reason?: string;
  nextAction?: string;
}
export interface HermesProviderRecovery {
  purpose: string;
  connectionId: string;
  provider: string;
  name: string;
  health: HermesConnection["health"];
  reason?: string;
  nextAction?: string;
}
export interface HermesManagedTask { taskId: string; profileId: string; state: string; model: HermesModelReference; }
export interface HermesModelsStatus {
  status: "ok" | "busy" | "unsupported" | "unavailable" | "conflict";
  modelStatus?: HarnessModelStatus;
  configuration?: AssistantTeamConfiguration;
  connections: HermesConnection[];
  tasks?: HermesManagedTask[];
  usage?: { profileId: string; model: string; inputTokens?: number | null; outputTokens?: number | null; actualCostUsd?: number | null; estimatedCostUsd?: number | null }[];
  pendingOAuth?: { connectionId: string; sessionId: string; verificationUrl: string; userCode: string }[];
  providerRecovery?: HermesProviderRecovery[];
  nextAction?: string;
  connectionId?: string;
  capability: { version: 1; management: boolean; taskDispatch: boolean; reason?: string };
}
export type HermesLocalRuntimeBackend = "cpu" | "cuda" | "vulkan" | "metal" | "hip";
export type HermesLocalAutoWorkload = "conversation" | "workers" | "both" | "vision";
export interface HermesLocalCatalogModel {
  id: string;
  label: string;
  modelId?: string;
  downloadedModelId?: string;
  sizeBytes?: number;
  fits: boolean;
  /** Why the model cannot run here at Assistant's 64K floor. */
  blocker?: "needs_engine_update" | "does_not_fit" | "context_below_64k";
  /** Listed but not yet runnable here, with the reason to show. */
  unavailableReason?: string;
  description?: string;
  /** Hermes' recommended quantization for this computer. */
  quantization?: string;
  /** Context window Hermes starts this model with here. */
  startWindow?: number;
  nativeContext?: number;
  recommended?: boolean;
}

/** How Hermes' preset placed a resident model, measured from the running server. */
export interface HermesLocalPlacement {
  /** The window llama.cpp granted the model. */
  grantedContextTokens?: number;
  /** Some weights stay in system RAM (e.g. Qwen4's Engram table). */
  spilled?: boolean;
}
export interface HermesLocalRuntimeModel {
  modelId: string;
  sizeBytes: number;
  loaded: boolean;
  placement?: HermesLocalPlacement;
}
export interface HermesLocalRuntimeJob {
  status: "ok";
  jobId: string;
  kind?: string;
  state: "running" | "paused" | "done" | "error";
  phase: string;
  doneBytes: number;
  totalBytes: number | null;
  canResume: boolean;
  canPause: boolean;
  backend?: HermesLocalRuntimeBackend;
  modelId?: string;
  candidateId?: string;
  variantId?: string;
  label?: string;
  reason?: string;
}
export interface HermesLocalHostSummary {
  os: "windows" | "macos" | "linux" | string;
  arch: string;
  memoryKind: "host" | "dedicated" | "unified";
  totalRamBytes: number;
  availableRamBytes: number;
  reservedRamBytes: number;
  /** The computer's GPU memory cap for local models, 25-95. */
  maxVramPercent?: number;
  totalVramBytes: number | null;
  availableVramBytes: number | null;
  accelerator: string | null;
  driver: string | null;
  freeDiskBytes?: number | null;
}
export interface HermesLocalAutoSummary {
  mode: "auto" | "manual";
  status: "ready" | "eligible" | "installing" | "no_candidate" | "stale" | "unsupported";
  activeCandidateId: string | null;
  activeVariantId: string | null;
  jobId?: string | null;
  cacheValid: boolean;
  recheckRecommended: boolean;
  reason: string;
}
export interface HermesLocalBindingSummary {
  mode: "auto" | "manual";
  explicit: boolean;
  provider: string | null;
  modelId: string | null;
  backend: HermesLocalRuntimeBackend | null;
  candidateId: string | null;
  variantId: string | null;
  presetSha256?: string | null;
}
/** Hermes reasoning effort per Assistant role that a managed receipt binds (Hermes `agent.reasoning_overrides`). */
export type HermesLocalReasoningByRole = Partial<Record<"conversation" | "workers", "none" | "low" | "medium">>;
export interface HermesLocalAutoCandidateMetrics {
  coldVisibleMs: number | null;
  warmVisibleMs: number | null;
  toolWallMs: number | null;
  warmDecodeTokPerSec: number | null;
  peakMemoryBytes: number;
}
export interface HermesLocalAutoCandidate {
  candidateId: string;
  variantId: string;
  modelAlias: string;
  parameterCount: number;
  policy: "auto" | "manual" | string;
  backend: HermesLocalRuntimeBackend | null;
  modelId: string | null;
  presetSha256?: string;
  reasoning?: HermesLocalReasoningByRole | null;
  servedContextTokens?: number;
  runtimeRevision?: string;
  engineInstalled?: boolean;
  staged?: boolean;
  requiredDownloadBytes?: number;
  memoryHeadroomBytes?: number;
  cacheValid?: boolean;
  eligible: boolean;
  blockers: string[];
  metrics?: HermesLocalAutoCandidateMetrics;
  reason?: string;
}
export interface HermesLocalRuntimeStatusResult {
  status: "ok" | "busy" | "unsupported" | "unavailable";
  version?: number;
  enabled?: boolean;
  backend?: HermesLocalRuntimeBackend | null;
  engineTag?: string;
  /** The llama.cpp build Hermes' lockfile pins. */
  pinnedTag?: string;
  /** The oldest llama.cpp build Assistant's curated models are qualified on. */
  qualifiedEngineTag?: string;
  running?: boolean;
  /** Hermes pins a newer build than the installed one, or the installed one is older than the qualified build. */
  updateAvailable?: boolean;
  activeModelId?: string | null;
  models?: HermesLocalRuntimeModel[];
  localModels?: LocalModelEnvelope[];
  availableBackends?: HermesLocalRuntimeBackend[];
  installedBackends?: HermesLocalRuntimeBackend[];
  catalogModels?: HermesLocalCatalogModel[];
  jobs?: HermesLocalRuntimeJob[];
  host?: HermesLocalHostSummary;
  auto?: HermesLocalAutoSummary;
  reason?: string;
}
export interface HermesLocalRuntimeJobResult {
  status: "ok" | "busy" | "unsupported" | "unavailable";
  jobId?: string | null;
  kind?: string;
  state?: "running" | "paused" | "done" | "error";
  phase?: string;
  doneBytes?: number;
  totalBytes?: number | null;
  canResume?: boolean;
  canPause?: boolean;
  paused?: boolean;
  resumed?: boolean;
  backend?: HermesLocalRuntimeBackend;
  modelId?: string;
  candidateId?: string;
  variantId?: string;
  label?: string;
  reason?: string;
}
export interface HermesLocalRuntimeSelectResult {
  status: "ok" | "busy" | "unsupported" | "unavailable";
  backend?: HermesLocalRuntimeBackend;
  engineTag?: string;
  modelId?: string;
  reasoning?: HermesLocalReasoningByRole;
  toolCalling?: boolean;
  streaming?: boolean;
  effectiveContext?: number;
  reason?: string;
}
export interface HermesLocalRuntimeAutoPlanResult {
  status: "ok" | "busy" | "unsupported" | "unavailable";
  version?: number;
  workload?: HermesLocalAutoWorkload;
  host?: HermesLocalHostSummary;
  currentBinding?: HermesLocalBindingSummary;
  recommended?: HermesLocalAutoCandidate | null;
  rankedCandidates?: HermesLocalAutoCandidate[];
  disqualifiedCandidates?: HermesLocalAutoCandidate[];
  manualOptions?: HermesLocalAutoCandidate[];
  cacheValid?: boolean;
  reason?: string;
}
export interface HermesLocalRuntimeAutoApplyResult {
  status: "ok" | "busy" | "unsupported" | "unavailable";
  state?: "installing" | "downloading" | "applied";
  code?: string;
  jobId?: string | null;
  backend?: HermesLocalRuntimeBackend;
  engineTag?: string;
  modelId?: string;
  candidateId?: string;
  variantId?: string;
  presetSha256?: string;
  reasoning?: HermesLocalReasoningByRole;
  toolCalling?: boolean;
  streaming?: boolean;
  effectiveContext?: number;
  cacheValid?: boolean;
  currentBinding?: HermesLocalBindingSummary;
  recommended?: HermesLocalAutoCandidate;
  host?: HermesLocalHostSummary;
  disqualifiedCandidates?: HermesLocalAutoCandidate[];
  reason?: string;
}
export interface HermesLocalRuntimeAutoRecheckResult {
  status: "ok" | "busy" | "unsupported" | "unavailable";
  version?: number;
  fitOk?: boolean;
  currentSelection?: HermesLocalBindingSummary | null;
  recommendedDowngrade?: HermesLocalAutoCandidate | null;
  memoryHeadroomBytes?: number | null;
  cacheValid?: boolean;
  reason?: string;
}
export interface HermesLocalRuntimeSelectProfileResult {
  status: "ok" | "busy" | "unsupported" | "unavailable";
  profileId?: string;
  backend?: HermesLocalRuntimeBackend;
  engineTag?: string;
  engineMode?: LocalEngineMode;
  modelId?: string;
  toolCalling?: boolean;
  streaming?: boolean;
  effectiveContext?: number;
  allocation?: HostLocalAllocationEvaluation;
  /** Load options Hermes already satisfied (e.g. granted context ≥ requested). */
  appliedLoadOptions?: string[];
  /** Load options Hermes cannot honor yet, keyed by option with an explicit reason. */
  blockedLoadOptions?: Record<string, string>;
  /** Shared reason when any requested load option was blocked. */
  loadOptionsReason?: string;
  placement?: HermesLocalPlacement;
  reason?: string;
}
export interface HermesRoleRoutingResult {
  status: "ok" | "busy" | "unsupported" | "unavailable";
  roleRouting?: RoleRoutingConfiguration;
  reason?: string;
}
/** A Strata server on the device, which the user installs and runs outside Avatar. */
export interface HermesStrataStatus {
  state: "ready" | "starting" | "not-installed";
  endpoint?: string;
  installUrl: string;
  /** Strata's `--family` name of the served model, e.g. `qwen4-35b-a3b`. */
  family?: string;
  model?: string;
  contextTokens?: number;
  vision?: boolean;
  engineVersion?: string;
  parallel?: number;
  /** True when this served family passed Avatar's multi-profile Hermes qualification. */
  qualified?: boolean;
  /** Hermes has the server as its `strata` custom endpoint. */
  registered?: boolean;
  reason?: string;
}
export type HermesCustomLocalEngineKind =
  | "ollama" | "strata" | "qwengine" | "lmstudio" | "vllm" | "sglang" | "llamacpp" | "mlx" | "custom";
/** Live status of a user-registered plug-and-play local OpenAI-compatible engine. */
export interface HermesCustomLocalEngineStatus {
  id: string;
  name: string;
  kind: HermesCustomLocalEngineKind;
  endpoint: string;
  baseUrl: string;
  state: "ready" | "starting" | "stopped";
  models: string[];
  hasApiKey: boolean;
  contextTokens?: number;
  supportsVision?: boolean;
  engineVersion?: string;
  meetsHermes64k?: boolean | null;
}
export interface HermesCustomLocalEngineProbe {
  state: "ready" | "starting" | "stopped";
  kind: HermesCustomLocalEngineKind;
  endpoint: string;
  baseUrl: string;
  models: string[];
  contextTokens?: number;
  supportsVision?: boolean;
  engineVersion?: string;
  meetsHermes64k?: boolean | null;
}
export type HermesLocalRuntimeResult =
  | HermesLocalRuntimeStatusResult
  | HermesLocalRuntimeJobResult
  | HermesLocalRuntimeSelectResult
  | HermesLocalRuntimeSelectProfileResult
  | HermesLocalRuntimeAutoPlanResult
  | HermesLocalRuntimeAutoApplyResult
  | HermesLocalRuntimeAutoRecheckResult;
export type HermesLocalRuntimeCommand =
  | { operation: "local_runtime_status"; includeCatalog?: boolean }
  | { operation: "local_runtime_install"; backend?: HermesLocalRuntimeBackend }
  /** Re-pins Hermes' llama.cpp build (`hermes pm lock --bump`), at least the qualified one, and installs it. */
  | { operation: "local_runtime_update_engine"; backend?: HermesLocalRuntimeBackend; version?: string }
  /** A Hermes catalog family id or exact variant id. */
  | { operation: "local_runtime_download"; backend?: HermesLocalRuntimeBackend; modelId: string }
  /** GGUF files from a Hugging Face repository, e.g. an Unsloth or bartowski quant. */
  | { operation: "local_runtime_download_browsed"; repo: string; paths: string[] }
  | { operation: "local_runtime_job" | "local_runtime_pause" | "local_runtime_resume"; jobId: string }
  /** Deletes a downloaded model; eject only unloads it from Hermes' router. */
  | { operation: "local_runtime_remove" | "local_runtime_eject"; modelId: string }
  | { operation: "local_runtime_select"; backend: HermesLocalRuntimeBackend; modelId: string }
  | { operation: "local_runtime_select_profile"; profileId: string; backend?: HermesLocalRuntimeBackend; modelId: string; variantId?: string; loadOptions?: LoadOptions }
  | { operation: "local_runtime_auto_plan"; workload?: HermesLocalAutoWorkload; includeManual?: boolean }
  | { operation: "local_runtime_auto_apply"; workload?: HermesLocalAutoWorkload; allowDownload?: boolean; allowReplaceExplicit?: boolean }
  | { operation: "local_runtime_auto_recheck"; workload?: HermesLocalAutoWorkload };
/** Transient IPC payload only: never persist or synchronize a credential. */
export type HermesModelsCommand =
  | { operation: "profile_model_status"; profileId: string }
  | { operation: "profile_model_configure"; profileId: string; connectionId: string; model: string; expectedRevision: string }
  | { operation: "profile_preferences"; profileId: string; apply: boolean; avatarReplyLength?: import("@assistant/core/conversation").AvatarReplyLength }
  | { operation: "profiles_list" }
  | { operation: "profile_read"; profileId: string }
  | { operation: "profile_create"; profileId: string; sourceProfileId?: string; template?: "general" | "research" | "coding" | "vision" }
  | { operation: "profile_save"; profileId: string; displayName: string; description: string; instructions: string; expectedRevision: string }
  | { operation: "profile_delete"; profileId: string; confirmation: string; expectedRevision: string }
  | { operation: "status" | "refresh" }
  | { operation: "approvals_read" }
  | { operation: "approvals_save"; mode: "smart" | "manual" | "off"; expectedRevision: string }
  | { operation: "connect"; connectionId: string; apiKey: string; accountId?: string; gatewayId?: string; gatewayToken?: string }
  | { operation: "disconnect"; connectionId: string }
  | { operation: "oauth_start"; connectionId: string }
  | { operation: "oauth_poll" | "oauth_cancel"; connectionId: string; sessionId: string }
  | { operation: "validate"; purpose: AssistantModelPurpose; model: HermesModelReference }
  | { operation: "configure"; configuration: AssistantTeamConfiguration }
  | { operation: "role_routing_status" }
  | { operation: "bot_chat_history_read"; sessionId: string; afterSeq?: number }
  | { operation: "bot_approvals_read"; deliveries: { deliveryId: string; profileId: string }[] }
  | { operation: "bot_approval_answer"; deliveryId: string; profileId: string; promptId: string; generation: number; choice: string }
  | { operation: "role_routing_save"; roleRouting: RoleRoutingConfiguration; localDeviceId?: string; applyLocalProfiles?: boolean }
  | { operation: "role_execute"; profileId: string; prompt: string; modelOverride?: HermesModelReference }
  | { operation: "goal_pause" | "goal_resume"; taskId: string }
  | { operation: "task_override"; taskId: string; model: HermesModelReference }
  /** Reads a running Strata server and registers it with Hermes as a custom endpoint. */
  | { operation: "strata_status"; endpoint?: string }
  /** Lists user-registered plug-and-play local OpenAI-compatible engines with live reachability. */
  | { operation: "local_engines_list" }
  /** Read-only probe of a local OpenAI-compatible engine URL (/health, /v1/models, /props). */
  | { operation: "local_engine_probe"; baseUrl: string; apiKey?: string; preset?: HermesCustomLocalEngineKind }
  /** Registers or updates a user-brought local engine across all Hermes profiles. */
  | {
    operation: "local_engine_register";
    id?: string;
    name: string;
    kind?: HermesCustomLocalEngineKind;
    baseUrl: string;
    apiKey?: string;
    clearApiKey?: boolean;
    contextTokens?: number;
    supportsVision?: boolean;
    defaultModel?: string;
  }
  /** Removes a user-brought local engine from Hermes when no profile still uses it. */
  | { operation: "local_engine_remove"; engineId: string }
  /** Runs Hermes' native streaming + tool-calling compatibility check against a local engine model. */
  | { operation: "local_engine_test"; engineId: string; model: string }
  | HermesLocalRuntimeCommand;
export interface HermesModelsResult extends Partial<HermesModelsStatus> {
  changed?: boolean;
  botHistory?: import("../harnessAdapter.js").HermesBotChatHistory;
  botApprovals?: { deliveryId: string; profileId: string; promptId: string; generation: number; command: string; description: string; choices: string[] }[];
  /** The app's own characters and this computer's Avatar mode; only `profile_read` of the Avatar profile reports them. */
  avatarCharacters?: { mode: "assistant" | "avatar"; assistant: { name: string; instructions: string }; avatar: { name: string; instructions: string } };
  status: "ok" | "busy" | "unsupported" | "unavailable" | "conflict";
  modelStatus?: HarnessModelStatus;
  reason?: string;
  sessionId?: string;
  verificationUrl?: string;
  userCode?: string;
  oauthStatus?: string;
  validated?: HermesModelReference;
  approvals?: { mode: "smart" | "manual" | "off" | "mixed"; alwaysAllow: boolean; mixed: boolean; revision: string; profiles: string[] };
  profiles?: HermesEditableProfile[];
  profile?: HermesEditableProfile & { instructions: string; revision: string };
  version?: number;
  enabled?: boolean;
  backend?: HermesLocalRuntimeBackend | null;
  engineTag?: string;
  running?: boolean;
  updateAvailable?: boolean;
  activeModelId?: string | null;
  models?: HermesLocalRuntimeModel[];
  availableBackends?: HermesLocalRuntimeBackend[];
  installedBackends?: HermesLocalRuntimeBackend[];
  catalogModels?: HermesLocalCatalogModel[];
  jobs?: HermesLocalRuntimeJob[];
  host?: HermesLocalHostSummary;
  strata?: HermesStrataStatus;
  engines?: HermesCustomLocalEngineStatus[];
  engine?: HermesCustomLocalEngineStatus;
  probe?: HermesCustomLocalEngineProbe;
  engineId?: string;
  model?: string;
  auto?: HermesLocalAutoSummary;
  jobId?: string | null;
  kind?: string;
  state?: "running" | "paused" | "done" | "error" | "installing" | "downloading" | "applied";
  phase?: string;
  doneBytes?: number;
  totalBytes?: number | null;
  canResume?: boolean;
  canPause?: boolean;
  paused?: boolean;
  resumed?: boolean;
  modelId?: string;
  candidateId?: string;
  variantId?: string;
  presetSha256?: string;
  label?: string;
  toolCalling?: boolean;
  streaming?: boolean;
  effectiveContext?: number;
  workload?: HermesLocalAutoWorkload;
  currentBinding?: HermesLocalBindingSummary;
  recommended?: HermesLocalAutoCandidate | null;
  rankedCandidates?: HermesLocalAutoCandidate[];
  disqualifiedCandidates?: HermesLocalAutoCandidate[];
  manualOptions?: HermesLocalAutoCandidate[];
  cacheValid?: boolean;
  code?: string;
  fitOk?: boolean;
  currentSelection?: HermesLocalBindingSummary | null;
  recommendedDowngrade?: HermesLocalAutoCandidate | null;
  memoryHeadroomBytes?: number | null;
  localModels?: LocalModelEnvelope[];
  appliedLoadOptions?: string[];
  blockedLoadOptions?: Record<string, string>;
  loadOptionsReason?: string;
  roleAssignments?: Record<string, string>;
  allocation?: HostLocalAllocationEvaluation;
  engineMode?: LocalEngineMode;
  profileId?: string;
  roleRouting?: RoleRoutingConfiguration;
  modelUsed?: HermesModelReference;
  replyText?: string;
  latencyMs?: number;
  servedContextTokens?: number;
}

/** Nonsecret native profile projection. Memories and credentials stay in Hermes. */
export interface HermesEditableProfile {
  profileId: string;
  displayName: string;
  description: string;
  model?: string;
  provider?: string;
  connectionId?: string;
  providerHealth?: HermesConnection["health"];
  providerReason?: string;
  providerNextAction?: string;
  protected: boolean;
  gatewayRunning: boolean;
}

export type HermesManagedFeature = "wake_word" | "voice_mode" | "computer_use";

export interface HermesProfileSummary {
  profileId: string;
  displayName: string;
  description?: string;
  active: boolean;
  model?: string;
  gatewayRunning?: boolean;
}

export interface HermesFeatureStatus {
  feature: HermesManagedFeature;
  supported: boolean;
  configured: boolean;
  running?: boolean;
  reason?: string;
  configuration?: Record<string, unknown>;
}

export type HermesLocalModelStatus = HarnessModelStatus;

export interface HermesJobDraft {
  name: string;
  prompt: string;
  schedule: string;
  enabled?: boolean;
  timezone?: string;
  /** Stable operation key used by crash-recoverable management workflows. */
  idempotencyKey?: string;
}

export interface HermesManagementCapabilities {
  version: string;
  acp: boolean;
  profiles: boolean;
  jobsApi: boolean;
  jobsSurface: "api-server" | "dashboard-compatibility" | "unavailable";
  wakeWord: boolean;
  voiceMode: boolean;
  computerUse: boolean;
  localModels: boolean;
  /** Source-qualified Assistant ACP extension, absent on ordinary Hermes hosts. */
  profileMessaging?: { version: 1; supported: boolean; isolatedModels: boolean; localWorkerOnly: boolean };
  unsupportedReasons: Record<string, string>;
}

export interface HermesManagementAdapter {
  /** Host-local messaging setup. Credentials never enter the fleet protocol. */
  readonly discord?: import("./discordGateway.js").HermesDiscordGateway;
  capabilities(): Promise<HermesManagementCapabilities>;
  harnesses(hostDeviceId: string, authorityEpoch: string): Promise<HarnessDescriptor[]>;
  listProfiles(): Promise<HermesProfileSummary[]>;
  createProfile(profileId: string, displayName: string): Promise<HermesProfileSummary>;
  startProfile(profileId: string): Promise<HermesProfileSummary>;
  stopProfile(profileId: string): Promise<HermesProfileSummary>;
  listJobs(profileId: string): Promise<HermesJob[]>;
  getJob(profileId: string, jobId: string): Promise<HermesJob>;
  createJob(profileId: string, draft: HermesJobDraft): Promise<HermesJob>;
  updateJob(profileId: string, jobId: string, expectedRevision: number, patch: Partial<HermesJobDraft>): Promise<HermesJob>;
  deleteJob(profileId: string, jobId: string, expectedRevision: number): Promise<void>;
  pauseJob(profileId: string, jobId: string, expectedRevision: number): Promise<HermesJob>;
  resumeJob(profileId: string, jobId: string, expectedRevision: number): Promise<HermesJob>;
  runJob(profileId: string, jobId: string, expectedRevision: number): Promise<HermesJob>;
  featureStatus(profileId: string): Promise<HermesFeatureStatus[]>;
  configureFeature(profileId: string, feature: HermesManagedFeature, configuration: Record<string, unknown>): Promise<HermesFeatureStatus>;
  modelStatus(profileId: string): Promise<HermesLocalModelStatus>;
  configureModel(profileId: string, connectionId: string, model: string, expectedProfileRevision: string): Promise<HermesLocalModelStatus>;
  /** Nonsecret projection of this device's Hermes connections and ready models. */
  modelCatalog?(profileId: string): Promise<DeviceModelCatalog>;
  /** Hermes-validated assignment of one purpose (validate, then configure). */
  assignModelPurpose?(profileId: string, purpose: AssistantModelPurpose, reference: HermesModelReference): Promise<DeviceModelCatalog>;
  /** Executes a bounded turn on one Hermes profile (bound model or validated override). */
  executeRoleTurn?(
    profileId: string,
    prompt: string,
    modelOverride?: HermesModelReference,
    options?: { idempotencyKey?: string; timeoutMs?: number },
  ): Promise<RoleExecuteResult>;
}

/** Profile editing uses the same native command owner as desktop settings. */
export type HermesProfileControl = (command: HermesModelsCommand) => Promise<HermesModelsResult>;

export class HermesProfileRevisionConflictError extends Error {
  constructor(readonly profile: HarnessEditableProfile) {
    super("This Hermes profile changed. Refresh it before retrying.");
    this.name = "HermesProfileRevisionConflictError";
  }
}

export class HermesRevisionConflictError extends Error {
  constructor(readonly expectedRevision: number, readonly canonicalRevision: number) {
    super(`Hermes job revision conflict: expected ${expectedRevision}, canonical revision is ${canonicalRevision}.`);
    this.name = "HermesRevisionConflictError";
  }
}
