import { HermesProfileRevisionConflictError } from "@assistant/adapters/browser";
import { harnessEditableProfileSchema, type LocalHardware, type StrataBuild } from "@assistant/core/harness-fleet";
import { hostMaintenanceResultSchema, type HostMaintenanceRequest, type HostMaintenanceResult, type PairedDeviceRecord as MaintenanceDevice } from "@assistant/core/conversation";
import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type {
  CompanionConfiguration,
  CompanionStatus,
  HarnessBackgroundTurn,
  HarnessAdapter,
  HarnessTurnNotice,
  HarnessCompletion,
  HarnessDiagnostics,
  HarnessEvent,
  HermesDashboardManagementOptions,
  HarnessInput,
  HarnessSession,
  HarnessStatus,
  PersonaControlResult,
  PermissionDecision,
  ReplyMetrics,
  SessionId,
  SessionOptions,
  ToolBrokerConfiguration
} from "@assistant/adapters/browser";
import { CompanionGatewayUnavailableError, HarnessNativeHumanOutcomeError, HarnessOutcomeUnknownError, HermesAcpPermissionLifecycle, HermesDashboardManagementAdapter } from "@assistant/adapters/browser";
import { markdownReportSchema, toolResultImageSchema } from "@assistant/core/conversation";
import type {
  PairingIdentity,
  PairedDeviceRecord,
} from "@assistant/core/browser";
import type {
  FinishRunResult,
  FinishRunInput,
  AdmitRunInput,
  CancelRunInput,
  ConversationRunSummary,
  NativeHumanObservation,
  ConversationWorkspaceDiagnostics,
  HarnessSessionRecord,
  SaveHarnessSessionInput,
  SaveHarnessLineageInput,
  SaveCompactionCheckpointInput,
  SaveMemoryProviderStatusInput,
  HarnessSessionLineageEntry,
  CompactionCheckpoint,
  MemoryControlRequest,
  MemoryControlResult,
  MemoryProviderStatus,
  StartRunInput,
  ConversationWorkspaceRepositoryErrorCode,
} from "@assistant/core/conversation";
import {
  ConversationWorkspaceRepositoryError,
  conversationCursorSchema,
  conversationMessageOrdinalSchema,
  conversationRevisionSchema,
  memoryControlResultSchema,
  memoryControlRequestSchema,
  parseConversationWorkspaceDiagnostics,
} from "@assistant/core/conversation";
import { normalizeHermesCompaction } from "./hermesCompaction.js";
import { normalizeFabricToolProgress } from "./fabricProgress.js";

export interface NativeSetupStatus {
  version: number; stage: string; state: "idle" | "running" | "error" | "ready";
  model: string | null; automaticModel: boolean; message: string;
  completedStages: string[]; findings: string[]; verification: Record<string, unknown> | null;
  doctor?: { version: number; checkedAt?: number | null; configurationMigrationIncomplete?: boolean; profiles: Array<{
    profile: string; status: "healthy" | "advisory" | "error" | "unavailable";
    hermesVersion?: string | null; nativeExitCode?: number | null;
    checks: Array<{ index: number; checkId?: string; label?: string; status: string; issues: number; manualIssues: number; warnings: number; failures: number }>;
  }> } | null;
}
export type NativeRuntimeSelection = { ownership: "managed" } | { ownership: "existing"; executable: string };
export interface NativeRuntimeInstallation {
  runtime: "ollama" | "hermes" | "opencode"; selected: NativeRuntimeSelection | null;
  candidates: NativeRuntimeSelection[]; dataHome: string;
}
export async function getRuntimeInstallations(): Promise<NativeRuntimeInstallation[] | null> {
  return invoke<NativeRuntimeInstallation[]>("assistant_desktop_runtime_installations");
}
export async function updateManagedOllama(): Promise<string | null> {
  return invoke<string>("assistant_desktop_managed_ollama_update");
}
export interface NativeBackgroundServiceStatus { supported: boolean; enabled: boolean; running: boolean; ready: boolean }
export async function getBackgroundServiceStatus(): Promise<NativeBackgroundServiceStatus | null> {
  return invoke<NativeBackgroundServiceStatus>("assistant_desktop_background_service");
}
export async function setBackgroundServiceEnabled(enabled: boolean): Promise<NativeBackgroundServiceStatus | null> {
  return invoke<NativeBackgroundServiceStatus>("assistant_desktop_background_service", { enabled });
}
export interface NativeLaunchAtLogin { supported: boolean; enabled: boolean }
/** Launch at login for this computer; pass `enabled` to change it. */
export async function launchAtLogin(enabled?: boolean): Promise<NativeLaunchAtLogin | null> {
  return invoke<NativeLaunchAtLogin>("assistant_desktop_launch_at_login", enabled === undefined ? {} : { enabled });
}
export interface FileSearchFolder { path: string; name: string; location: string; available: boolean }
export interface FileSearchState {
  enabled: boolean; folders: FileSearchFolder[]; suggestions: FileSearchFolder[];
  progress?: { listed: boolean; files: number; unread: number; pictures: number; undescribed: number };
  noVision: boolean;
}
/** File search on this computer; pass `change` to choose folders or turn it on or off. */
export const fileSearch = (change?: { enabled: boolean; folders: string[] }) => invoke<FileSearchState>("assistant_desktop_files", change ? { change } : {});
export const chooseFileFolder = async () => invoke<FileSearchFolder | null>("assistant_desktop_files_choose");
export async function previewFoundFile(id: string, request: string): Promise<{ picture?: string; excerpt?: string }> {
  return await invoke<{ picture?: string; excerpt?: string }>("assistant_desktop_files_preview", { id, request }) ?? {};
}
export async function openFoundFile(id: string, inFolder: boolean): Promise<void> {
  await invoke<void>("assistant_desktop_files_open", { id, inFolder });
}
/** Avatar mode: this computer's overlay. Its character is written into the saved Avatar profile by the app. */
export interface AvatarModeStatus {
  enabled: boolean; overlaySupported: boolean;
  /** The person's choice for the character moving their windows. With hobbies on it may anyway. */
  moveWindows: boolean; hobbies: boolean;
}
export const getAvatarMode = () => invoke<AvatarModeStatus>("assistant_desktop_avatar_mode");
/** Show her on this computer, or hide her while she is on another one. Changes no preference. */
export const setCharacterHere = (here: boolean) => invoke<AvatarModeStatus>("assistant_desktop_avatar_mode", { here });
export const setMoveWindows = (moveWindows: boolean) => invoke<AvatarModeStatus>("assistant_desktop_avatar_mode", { moveWindows });
export const setAvatarMode = (enabled: boolean) => invoke<AvatarModeStatus>("assistant_desktop_avatar_mode", { enabled });
/** Optional external API for third-party LLM clients; normal Assistant clients never use it. */
export interface DeveloperApiSettings {
  enabled: boolean; port: number; models: string[]; agents: string[]; maxConcurrent: number;
  maxBodyBytes: number; maxRequestSeconds: number; allowedOrigins: string[]; publicUrl: string | null;
}
export interface DeveloperApiKey {
  id: string; name: string; models: string[]; agents: string[]; requestsPerMinute: number; maxConcurrent: number;
  expiresAt: number; revoked: boolean; createdAt: number; allowApprovals: boolean;
}
export interface DeveloperApiStatus {
  available: boolean; unavailableReason: string | null; listenError: string | null;
  availableModels: string[]; availableAgents: string[]; responsesQualified: boolean;
  snapshot: null | {
    settings: DeveloperApiSettings; keys: DeveloperApiKey[]; listeningUrl: string | null;
    activeRequests: number; acceptedRequests: number; rejectedRequests: number; lastUsed: Record<string, number>;
  };
}
export interface DeveloperApiIssueKey {
  name: string; models: string[]; agents: string[]; requestsPerMinute: number; maxConcurrent: number; expiresAt: number; allowApprovals: boolean;
}
export const t3Agent = (agent: string, enabled?: boolean) => invoke<boolean>("assistant_desktop_t3_hermes", { agent, enabled }) ?? Promise.reject(new Error("T3 Code requires the desktop app."));
export const getDeveloperApiStatus = () => invoke<DeveloperApiStatus>("assistant_desktop_developer_api_status");
export const configureDeveloperApi = (settings: DeveloperApiSettings) => invoke<DeveloperApiStatus>("assistant_desktop_developer_api_configure", { settings });
export const issueDeveloperApiKey = (args: DeveloperApiIssueKey) => invoke<{ key: DeveloperApiKey; secret: string }>("assistant_desktop_developer_api_issue_key", { args });
export const revokeDeveloperApiKey = (id: string) => invoke<DeveloperApiStatus>("assistant_desktop_developer_api_revoke_key", { id });
export const stopDeveloperApiSharing = () => invoke<DeveloperApiStatus>("assistant_desktop_developer_api_stop");
export async function selectRuntimeInstallation(runtime: "ollama" | "hermes" | "opencode", selection: NativeRuntimeSelection): Promise<NativeRuntimeInstallation[] | null> {
  return invoke<NativeRuntimeInstallation[]>("assistant_desktop_runtime_select", { runtime, selection });
}
export async function getAssistantSetupStatus(): Promise<NativeSetupStatus | null> {
  return invoke<NativeSetupStatus>("assistant_desktop_setup_status");
}
export async function exportAssistantSetupDiagnostics(): Promise<boolean | null> {
  return invoke<boolean>("assistant_desktop_setup_export");
}
export async function prepareAssistantSetup(selectedModel?: string): Promise<NativeSetupStatus | null> {
  return invoke<NativeSetupStatus>("assistant_desktop_setup_prepare", { selectedModel });
}
// Multiple views consume the same native progress stream within a WebView.
function sharedNativeEvent<T>(name: string) {
  const listeners = new Set<(value: T) => void>();
  let registration: Promise<() => void> | undefined;
  return async (listener: (value: T) => void) => {
    if (!isTauriEnvironment()) return () => undefined;
    listeners.add(listener);
    const pending = registration ??= listen<T>(name, event => {
      for (const notify of listeners) notify(event.payload);
    });
    try {
      const stop = await pending;
      return () => {
        listeners.delete(listener);
        if (!listeners.size && registration === pending) {
          registration = undefined;
          stop();
        }
      };
    } catch (error) {
      listeners.delete(listener);
      if (registration === pending) registration = undefined;
      throw error;
    }
  };
}

export interface NativeComponentDownload { component: string; completed: number; total?: number }
export const subscribeComponentDownload = sharedNativeEvent<NativeComponentDownload>("assistant://component-download");
export const subscribeAssistantSetup = sharedNativeEvent<NativeSetupStatus>("assistant://setup-progress");
export async function startOllama(): Promise<boolean> {
  const pending = invoke<void>("assistant_desktop_ollama_start");
  if (!pending) return false;
  await pending; return true;
}

export interface NativeOllamaStatus {
  provider?: "ollama" | "external";
  installed: boolean;
  serverReachable: boolean;
  models: string[];
  recommendedModel: string;
  selectedModel: string;
  status: "missing" | "available" | "ready";
  systemMemoryGb: number | null;
  /** The running server's version; null when it does not answer. */
  version?: string | null;
  /** Free bytes where Ollama stores models. */
  availableStorageBytes?: number | null;
}

export interface NativeOllamaProgress {
  model: string;
  status: string;
  digest?: string | null;
  total?: number | null;
  completed?: number | null;
}

export interface NativeHermesStatus {
  installed: boolean;
  version?: string | null;
  python: string;
  status: "missing" | "available" | "ready";
  missingSetup: string[];
  home: string;
  message: string;
}

export interface NativeHermesUpdateOutcome {
  checked: boolean;
  updated: boolean;
  deferred: boolean;
  currentVersion?: string | null;
  latestVersion?: string | null;
  message: string;
}

export async function getNativeHermesWorkspace(): Promise<string | null> {
  return await invoke<string | null>("assistant_desktop_hermes_workspace") ?? null;
}

export async function chooseNativeHermesWorkspace(): Promise<string | null> {
  return await invoke<string | null>("assistant_desktop_hermes_choose_workspace") ?? null;
}

export async function clearNativeHermesWorkspace(): Promise<void> {
  await invoke<void>("assistant_desktop_hermes_clear_workspace");
}

export interface NativeHermesProgress {
  step: string;
  status: "info" | "success" | "error";
  message: string;
}

export interface NativeSpeechModelStatus {
  modelId: string;
  installed: boolean;
  ready: boolean;
  archiveBytes: number;
  sha256: string;
  license: string;
  language: string;
  message: string;
}

export interface NativeSpeechModelProgress {
  modelId: string;
  state: "downloading" | "verifying" | "ready" | "cancelled";
  downloadedBytes: number;
  totalBytes: number;
  message: string;
}

export interface NativeSpeechTranscript {
  text: string;
  sampleRate: number;
  sampleCount: number;
}

export async function loadNativeDesktopDeviceId(): Promise<string> {
  // OpenRTC's persistent installation id is the Assistant device id. The
  // native owner cuts an install on an older app-minted id over to it once.
  const apiKey = import.meta.env.VITE_OPENRTC_API_KEY;
  const preferredDeviceId = apiKey
    ? await (await import("@assistant/core/browser")).nativeOpenRtcDeviceId(apiKey)
    : undefined;
  const deviceId = await invoke<string | null>("assistant_desktop_device_identity_load", { preferredDeviceId });
  if (
    typeof deviceId !== "string"
    || deviceId.length === 0
    || deviceId.length > 128
    || !/^[A-Za-z0-9_.:-]+$/.test(deviceId)
  ) {
    throw new Error("The native Assistant device identity is invalid.");
  }
  return deviceId;
}

const DEVICE_NAME_MAX_CHARS = 64;

/** Trim, drop control characters, collapse whitespace and cap length. */
export function sanitizeDeviceDisplayName(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = raw
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const capped = Array.from(cleaned).slice(0, DEVICE_NAME_MAX_CHARS).join("").trim();
  return capped.length > 0 ? capped : undefined;
}

/** OS computer name (e.g. "Morgan's MacBook Pro"); undefined when unavailable. */
export async function loadNativeDesktopComputerName(): Promise<string | undefined> {
  try {
    return sanitizeDeviceDisplayName(await invoke<string | null>("assistant_desktop_computer_name"));
  } catch {
    return undefined;
  }
}

export interface NativeHarnessEvent {
  requestId: string;
  sessionId: string;
  kind: string;
  text?: string | null;
  payload: unknown;
}

export function nativeHarnessCompletion(event: NativeHarnessEvent): HarnessCompletion | undefined {
  const value = event.payload;
  if (!isRecord(value) || value.version !== 1 || value.sessionId !== event.sessionId
      || typeof value.deliveryId !== "string" || !value.deliveryId || value.deliveryId.length > 1024
      || typeof value.targetSessionId !== "string" || !value.targetSessionId || value.targetSessionId.length > 512
      || typeof value.rowId !== "number" || !Number.isSafeInteger(value.rowId) || value.rowId <= 0
      || typeof value.text !== "string" || new TextEncoder().encode(value.text).length > 64 * 1024
      || (value.noticeId !== undefined && typeof value.noticeId !== "string")) return undefined;
  const worker = value.workerResult;
  const chat = value.chatResult;
  if ((value.noticeId === "bot_chat_result") !== (chat !== undefined)) return undefined;
  if (chat !== undefined && (!isRecord(chat) || typeof chat.conversationId !== "string"
      || !chat.conversationId || chat.conversationId.length > 128 || worker !== undefined
      || value.noticeId !== "bot_chat_result" || !/^hermes-chat:[a-f0-9]{64}$/.test(value.deliveryId))) return undefined;
  if (worker !== undefined && (!isRecord(worker) || !["deliveryId", "taskConversationId", "taskRunId", "sourceConversationId", "sourceRunId", "sourceSessionId"]
    .every(key => typeof worker[key] === "string" && worker[key].length > 0 && worker[key].length <= 128)
    || !/^[a-f0-9]{32,64}$/.test(String(worker.deliveryId)) || worker.taskRunId !== `bot:${worker.deliveryId}`
    || worker.sourceSessionId !== event.sessionId)) return undefined;
  return { version: 1, deliveryId: value.deliveryId, rowId: value.rowId, sessionId: event.sessionId,
    targetSessionId: value.targetSessionId, text: value.text,
    ...(worker ? { workerResult: worker as NonNullable<HarnessCompletion["workerResult"]> } : {}),
    ...(chat ? { chatResult: chat as NonNullable<HarnessCompletion["chatResult"]> } : {}),
    ...(typeof value.noticeId === "string" ? { noticeId: value.noticeId } : {}) };
}

/** Hermes' compaction counts or memory-review line for a turn, as the gateway bounded them. */
export function nativeTurnNotice(event: NativeHarnessEvent): HarnessTurnNotice | undefined {
  const value = event.payload;
  if (event.kind !== "turn_notice" || !isRecord(value) || !event.sessionId.startsWith("companion:") || !event.requestId) return;
  const count = (field: unknown) => typeof field === "number" && Number.isSafeInteger(field) && field >= 0 ? field : null;
  const label = (field: unknown) => typeof field === "string" && /^[a-z_]{1,32}$/u.test(field) ? field : null;
  if (value.notice === "compaction") {
    return { requestId: event.requestId, sessionId: event.sessionId, notice: "compaction", kind: label(value.kind),
      reason: label(value.reason), beforeTokens: count(value.beforeTokens), afterTokens: count(value.afterTokens) };
  }
  if (value.notice === "memory" && typeof value.text === "string" && value.text.trim() && value.text.length <= 512) {
    return { requestId: event.requestId, sessionId: event.sessionId, notice: "memory", text: value.text.trim() };
  }
  return undefined;
}

/** Validate attribution before any background frame reaches the task owner. */
export function nativeBackgroundTurn(event: NativeHarnessEvent): HarnessBackgroundTurn | undefined {
  const envelope = event.payload;
  if (!isRecord(envelope) || !isRecord(envelope.turn)) return;
  const turn = envelope.turn;
  if (turn.version !== 1 || turn.role !== "worker" || !["offered", "started", "finished"].includes(String(turn.phase))
    || turn.sessionId !== event.sessionId || turn.requestId !== event.requestId
    || typeof turn.deliveryId !== "string" || !/^[a-f0-9]{32,64}$/.test(turn.deliveryId)
    || turn.requestId !== `bot:${turn.deliveryId}`
    || typeof turn.sourceSessionId !== "string"
    || (!turn.sourceSessionId.startsWith("companion:") && !turn.sourceSessionId.startsWith("profile/assistant-companion/"))
    || typeof turn.sourceConversationId !== "string" || !turn.sourceConversationId || turn.sourceConversationId.length > 128
    || typeof turn.sourceRunId !== "string" || !turn.sourceRunId || turn.sourceRunId.length > 128
    || typeof turn.brief !== "string" || turn.brief.length > 16000) return;
  if (turn.recovery !== undefined && (turn.recovery !== "native_delivery_v1" || turn.phase === "offered")) return;
  const botModeProfileTurn = turn.sourceSessionId.startsWith("profile/assistant-companion/")
    && turn.nativeGoal === undefined && turn.nativeTaskId === undefined && turn.nativeRunId === undefined && turn.goalDeliveryId === undefined;
  if (botModeProfileTurn) {
    if (typeof turn.profileId !== "string" || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(turn.profileId)
      || turn.profileId === "assistant-companion"
      || turn.sessionId !== `bot-dm:${turn.profileId}:${turn.deliveryId}`) return;
  } else {
    const nativeFields = [turn.nativeTaskId, turn.nativeRunId, turn.nativeGoal, turn.profileId, turn.goalDeliveryId];
    if (nativeFields.some(value => value !== undefined) && (
      (typeof turn.profileId !== "string" || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(turn.profileId) || turn.profileId === "assistant-companion")
      || typeof turn.goalDeliveryId !== "string" || !/^(?:[a-f0-9]{32}|[a-f0-9]{64})$/.test(turn.goalDeliveryId)
    )) return;
    if (turn.nativeGoal !== undefined) {
      const goal = turn.nativeGoal;
      if (!isRecord(goal) || Object.keys(goal).length !== 3 || goal.version !== 1
        || typeof goal.sessionId !== "string" || !goal.sessionId || goal.sessionId.length > 128
        || typeof goal.createdAt !== "number" || !Number.isFinite(goal.createdAt) || goal.createdAt <= 0
        || turn.sessionId !== `goal:${goal.sessionId}`
        || turn.nativeTaskId !== undefined || turn.nativeRunId !== undefined) return;
    } else if (nativeFields.some(value => value !== undefined) && (
      !["default", "builder", "researcher", "orchestrator"].includes(String(turn.profileId))
      || typeof turn.nativeTaskId !== "string" || !/^t_[a-f0-9]{8,64}$/.test(turn.nativeTaskId)
      || typeof turn.nativeRunId !== "number" || !Number.isSafeInteger(turn.nativeRunId) || turn.nativeRunId < 1
    )) return;
  }
  const result = { ...turn } as unknown as HarnessBackgroundTurn;
  const raw = envelope.event;
  const kind = String(envelope.kind);
  const text = typeof envelope.text === "string" ? envelope.text : "";
  const base = { requestId: event.requestId, sessionId: event.sessionId, payload: raw };
  if (kind === "permission_request") result.event = { ...base, kind: "permission", permissionRequestId: nativePermissionRequestId(event.requestId, raw) };
  else if (kind === "agent_message_chunk") result.event = { ...base, kind: "message", text };
  else if (kind === "agent_thought_chunk") result.event = { ...base, kind: "thought", text: acpThoughtText(raw) };
  else if (kind.includes("tool")) result.event = { ...base, kind: "tool", payload: normalizeFabricToolProgress(raw) ?? raw };
  return result;
}

import type { NativeSelfConfigApproval } from "./selfConfigApprovals.js";

export interface NativeFabricPendingApproval {
  subjectDigest: string;
  action: "tool.call";
  toolId: string;
  callerIdentity: string;
  requestedAt: string;
  expiresAt: string;
}

export interface NativeFabricStatus {
  databaseOk: boolean;
  schemaVersion: number;
  catalogRevision: number;
  activeLeases: number;
  activeTools: number;
  pendingProposals: number;
  unacknowledgedOutbox: number;
  auditChainOk: boolean;
  warnings: string[];
}

type NativeWorkspaceRequest =
  | { type: "initialize" }
  | { type: "initialize_workspace"; host_device_id: string }
  | { type: "admit_run"; request: AdmitRunInput }
  | { type: "start_run"; request: StartRunInput }
  | { type: "finish_run"; request: FinishRunInput }
  | { type: "cancel_run"; request: CancelRunInput }
  | { type: "get_run"; run_id: string }
  | { type: "list_recoverable_runs" }
  | { type: "list_native_human_observations" }
  | { type: "save_harness_session"; request: SaveHarnessSessionInput }
  | { type: "get_harness_session"; conversation_id: string; adapter_id: string }
  | { type: "list_harness_sessions"; adapter_id: string }
  | { type: "save_harness_lineage"; request: SaveHarnessLineageInput }
  | { type: "list_harness_lineage"; logical_assistant_id: string }
  | { type: "save_compaction_checkpoint"; request: SaveCompactionCheckpointInput }
  | { type: "list_compaction_checkpoints"; logical_assistant_id: string }
  | { type: "save_memory_provider_status"; request: SaveMemoryProviderStatusInput }
  | { type: "get_memory_provider_status"; logical_assistant_id: string }
  | { type: "workspace_diagnostics" }
  | { type: "retry_writable_storage" };

interface NativeWorkspaceResponseMap {
  initialize: { ready: boolean };
  initialize_workspace: { ready: boolean; schemaVersion: number; hostEpoch: string; hostDeviceId: string };
  admit_run: { duplicate: boolean; run: ConversationRunSummary };
  start_run: ConversationRunSummary;
  finish_run: FinishRunResult;
  cancel_run: { duplicate: boolean; run: ConversationRunSummary };
  get_run: ConversationRunSummary | null;
  list_recoverable_runs: ConversationRunSummary[];
  list_native_human_observations: NativeHumanObservation[];
  save_harness_session: HarnessSessionRecord;
  get_harness_session: HarnessSessionRecord | null;
  list_harness_sessions: HarnessSessionRecord[];
  save_harness_lineage: HarnessSessionLineageEntry;
  list_harness_lineage: HarnessSessionLineageEntry[];
  save_compaction_checkpoint: CompactionCheckpoint;
  list_compaction_checkpoints: CompactionCheckpoint[];
  save_memory_provider_status: MemoryProviderStatus;
  get_memory_provider_status: MemoryProviderStatus | null;
  workspace_diagnostics: ConversationWorkspaceDiagnostics;
  retry_writable_storage: { recovered: boolean; writable: boolean };
}

type NativePairingRequest =
  | { type: "pair_device"; record: PairedDeviceRecord }
  | { type: "list_paired_devices" }
  | { type: "revoke_device"; device_id: string; revoked_at: string }
  | { type: "remove_device"; device_id: string }
  | { type: "get_paired_device"; device_id: string };

interface NativePairingResponseMap {
  pair_device: { stored: boolean };
  list_paired_devices: PairedDeviceRecord[];
  revoke_device: { revoked: boolean };
  remove_device: { removed: boolean };
  get_paired_device: PairedDeviceRecord | null;
}

function invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> | null {
  if (!isTauriEnvironment()) {
    return null;
  }
  return tauriInvoke<T>(command, args);
}

/** One request against the executor's local tables. */
export async function nativeExecutorRequest<K extends keyof NativeWorkspaceResponseMap>(
  request: Extract<NativeWorkspaceRequest, { type: K }>,
  remoteWorkspace = false,
): Promise<NativeWorkspaceResponseMap[K] | null> {
  try {
    const result = invoke<{ payload: NativeWorkspaceResponseMap[K] }>(
      "assistant_desktop_conversation_workspace",
      remoteWorkspace ? { request, remoteWorkspace } : { request },
    );
    if (!result) return null;
    const response = await result;
    return response?.payload ?? null;
  } catch (error) {
    throw classifyNativeConversationRepositoryError(error);
  }
}

async function pairingRepositoryRequest<K extends keyof NativePairingResponseMap>(
  request: Extract<NativePairingRequest, { type: K }>,
): Promise<NativePairingResponseMap[K] | null> {
  const result = invoke<{ payload: NativePairingResponseMap[K] }>(
    "assistant_desktop_conversation_pairing",
    { request },
  );
  if (!result) return null;
  const response = await result;
  return response?.payload ?? null;
}

/**
 * Tauri currently transports Rust command failures as strings. Keep the
 * compatibility mapping centralized and exact: no substring taxonomy and no
 * native diagnostic is reflected into the product protocol or UI.
 */
function classifyNativeConversationRepositoryError(error: unknown): Error {
  const diagnostic = typeof error === "string"
    ? error
    : error instanceof Error
      ? error.message
      : "";
  // rusqlite wraps our explicit domain failures in InvalidParameterName's
  // display prefix before Tauri transports them as strings. Strip only that
  // known wrapper, then keep the closed, exact-match taxonomy below.
  const domainDiagnostic = diagnostic.startsWith("Invalid parameter name: ")
    ? diagnostic.slice("Invalid parameter name: ".length)
    : diagnostic;
  const code = NATIVE_CONVERSATION_REPOSITORY_ERROR_CODES.get(domainDiagnostic);
  return code
    ? new ConversationWorkspaceRepositoryError(code, undefined, { cause: error })
    : new Error("The native conversation workspace repository failed.", { cause: error });
}

const NATIVE_CONVERSATION_REPOSITORY_ERROR_CODES =
  new Map<string, ConversationWorkspaceRepositoryErrorCode>([
  ["run id was reused with different content", "conflict"],
  ["harness lineage id was reused with different content", "conflict"],
  ["compaction checkpoint id was reused with different content", "conflict"],
  ["run does not exist", "not_found"],
  ["database or disk is full", "storage_full"],
  ]);

export async function initializeNativeConversationRepository(): Promise<boolean> {
  const result = await nativeExecutorRequest({ type: "initialize" });
  return result?.ready ?? false;
}

export async function getNativeConversationWorkspaceDiagnostics(remoteWorkspace = false):
Promise<ConversationWorkspaceDiagnostics | null> {
  const result = await nativeExecutorRequest({ type: "workspace_diagnostics" }, remoteWorkspace);
  return result === null ? null : parseConversationWorkspaceDiagnostics(result);
}

export function retryNativeConversationWritableStorage(remoteWorkspace = false):
Promise<{ recovered: boolean; writable: boolean } | null> {
  return nativeExecutorRequest({ type: "retry_writable_storage" }, remoteWorkspace);
}

export async function initializeNativeConversationWorkspace(
  hostDeviceId: string,
): Promise<{ ready: boolean; schemaVersion: number; hostEpoch: string; hostDeviceId: string } | null> {
  return nativeExecutorRequest({
    type: "initialize_workspace",
    host_device_id: hostDeviceId,
  });
}

export async function pairNativeConversationDevice(record: PairedDeviceRecord): Promise<boolean> {
  const result = await pairingRepositoryRequest({
    type: "pair_device",
    record
  });
  return result?.stored ?? false;
}

export async function getNativePairedConversationDevice(
  deviceId: string
): Promise<PairedDeviceRecord | null> {
  return pairingRepositoryRequest({
    type: "get_paired_device",
    device_id: deviceId
  });
}

export async function listNativePairedConversationDevices(): Promise<PairedDeviceRecord[] | null> {
  return pairingRepositoryRequest({ type: "list_paired_devices" });
}

export async function revokeNativeConversationDevice(
  deviceId: string,
  revokedAt = new Date().toISOString()
): Promise<boolean> {
  const result = await pairingRepositoryRequest({
    type: "revoke_device",
    device_id: deviceId,
    revoked_at: revokedAt
  });
  return result?.revoked ?? false;
}

/** Allow a revoked device again, here and for the whole account. */
export async function restoreNativeConversationDevice(
  deviceId: string,
  expectedRevokedAt: string,
): Promise<boolean> {
  const result = await invokeNativeHistoryReplica({ type: "restore_device", deviceId, expectedRevokedAt });
  return (result as { restored?: boolean } | null)?.restored ?? false;
}

export async function removeNativeConversationDevice(
  deviceId: string,
): Promise<boolean> {
  const result = await pairingRepositoryRequest({
    type: "remove_device",
    device_id: deviceId,
  });
  return result?.removed ?? false;
}

export async function loadNativePairingIdentity(deviceId: string): Promise<PairingIdentity | null> {
  const result = invoke<PairingIdentity | null>("assistant_desktop_pairing_identity_load", {
    deviceId
  });
  return result ? result : null;
}

export async function storeNativePairingIdentity(identity: PairingIdentity): Promise<boolean> {
  const result = invoke<void>("assistant_desktop_pairing_identity_store", {
    deviceId: identity.deviceId,
    identity
  });
  if (!result) return false;
  await result;
  return true;
}

export async function deleteNativePairingIdentity(deviceId: string): Promise<boolean> {
  const result = invoke<void>("assistant_desktop_pairing_identity_delete", { deviceId });
  if (!result) return false;
  await result;
  return true;
}

export async function listNativeFabricPendingApprovals(): Promise<NativeFabricPendingApproval[] | null> {
  return invoke<NativeFabricPendingApproval[]>("assistant_desktop_fabric_pending_approvals");
}

export async function listNativeSelfConfigApprovals(): Promise<NativeSelfConfigApproval[] | null> {
  return invoke<NativeSelfConfigApproval[]>("assistant_desktop_self_config_pending_approvals");
}

export async function decideNativeSelfConfigApproval(id: string, allow: boolean): Promise<boolean> {
  const result = invoke<void>("assistant_desktop_self_config_decide_approval", { id, allow });
  if (!result) return false;
  await result;
  return true;
}

export async function getNativeFabricStatus(): Promise<NativeFabricStatus | null> {
  return invoke<NativeFabricStatus>("assistant_desktop_fabric_status");
}

export async function decideNativeFabricApproval(
  subjectDigest: string,
  allow: boolean
): Promise<boolean> {
  const result = invoke<void>("assistant_desktop_fabric_decide_approval", {
    subjectDigest,
    allow
  });
  if (!result) return false;
  await result;
  return true;
}

export async function getOllamaStatus(selectedModel?: string): Promise<NativeOllamaStatus | null> {
  return invoke<NativeOllamaStatus>("assistant_desktop_ollama_status", { selectedModel });
}

export async function getOllamaInventory(): Promise<NativeOllamaStatus | null> {
  return invoke<NativeOllamaStatus>("assistant_desktop_ollama_status", { inventoryOnly: true });
}

/** Loads a local Ollama model and checks that Hermes gets its context window. */
export async function loadOllamaModel(
  model: string,
  options: { verify?: boolean; keepAliveSeconds?: number; contextTokens?: number } = {},
): Promise<void> {
  await invoke<void>("assistant_desktop_ollama_load_model", { model, ...options });
}

/** An installed tag as Ollama's `/api/tags` and `/api/show` describe it. */
export interface NativeOllamaModelDetail {
  model: string;
  installedBytes?: number | null;
  quantization?: string | null;
  /** The window the model's own configuration asks for, when it has one. */
  contextTokens?: number | null;
  /** The largest window the model supports. */
  nativeContextTokens?: number | null;
}

export async function listOllamaModelDetails(): Promise<NativeOllamaModelDetail[]> {
  return (await invoke<NativeOllamaModelDetail[]>("assistant_desktop_ollama_models")) ?? [];
}

/** This computer's cap on GPU (or unified) memory for local models. */
export interface NativeVramBudget {
  maxVramPercent: number;
  totalBytes: number | null;
  memoryKind: string | null;
  vramBudgetBytes: number | null;
  reservedBytes: number | null;
  /** The `OLLAMA_GPU_OVERHEAD` value for an Ollama server started outside Avatar. */
  ollamaGpuOverhead: string | null;
  managedOllama: boolean;
  managedServerApplied: boolean;
}

/** Reads the cap, or saves `maxVramPercent` (25–95) when given. */
export async function vramBudget(maxVramPercent?: number): Promise<NativeVramBudget | null> {
  const result = invoke<NativeVramBudget>("assistant_desktop_vram_budget", maxVramPercent === undefined ? {} : { maxVramPercent });
  return result ? await result : null;
}

/** Avatar's own llama.cpp on this computer, as `assistant_desktop_fast_llama` reports it. */
export interface FastLlamaStatus {
  status: "ok";
  engineId: "avatar-llama";
  build: string;
  installed: boolean;
  hardware: LocalHardware;
  server: { state: "not-installed" | "stopped" | "starting" | "ready"; endpoint?: string; model?: string; contextTokens?: number };
  models: Array<{ file: string; model: string; bytes: number }>;
  governor?: { action: string; reason: string; atUnix: number } | null;
  error?: string | null;
}

export type FastLlamaCommand =
  | { operation: "status" | "install" | "stop" }
  | { operation: "download"; files: ReadonlyArray<{ repo: string; path: string; saveAs: string; sha256?: string }> }
  | { operation: "serve"; request: FastLlamaServeRequest }
  | { operation: "remove"; model: string };

export interface FastLlamaServeRequest {
  file: string; window: number; spec?: "mtp"; draftMax?: number; lazy?: boolean; mmproj?: string;
  fitWindow?: boolean; kv?: "q8_0" | "q4_0";
  sampling?: { temperature: number; topP: number; topK: number; minP: number };
}

/** Installs, downloads to, serves, stops or removes models from Avatar's llama.cpp; null outside the desktop app. */
export async function fastLlama(command: FastLlamaCommand): Promise<unknown> {
  const result = invoke<unknown>("assistant_desktop_fast_llama", { ...command });
  return result ? await result : null;
}

/** The owner's limits on the memory Strata takes; null leaves one automatic. */
export interface StrataLimits {
  /** GB of RAM to leave for other apps. */
  keepFreeGib: number | null;
  maxChats: number | null;
}

/** Strata as Avatar runs it, as `assistant_desktop_strata` reports it. */
export interface ManagedStrataStatus {
  status: "ok";
  engineId: "strata";
  version: string;
  /** 64-bit Windows or Linux with an NVIDIA GPU. */
  supported: boolean;
  installed: boolean;
  server: { state: "not-installed" | "stopped" | "starting" | "ready"; endpoint?: string; model?: string; contextTokens?: number; parallel?: number };
  models: Array<{ model: string; bytes: number }>;
  limits?: StrataLimits;
  error?: string | null;
}

export type StrataCommand =
  | { operation: "status" | "install" | "stop" }
  | { operation: "prepare" | "serve"; request: StrataBuild & { model: string } }
  | { operation: "remove"; model: string }
  | { operation: "limits"; limits: StrataLimits };

/** Installs Strata, or prepares, serves, stops or removes one of its models; null outside the desktop app. */
export async function strataEngine(command: StrataCommand): Promise<ManagedStrataStatus | null> {
  const result = invoke<ManagedStrataStatus>("assistant_desktop_strata", { ...command });
  return result ? await result : null;
}

/** Installs the engine and the variant's files, then serves it; Hermes gets the endpoint when it is ready. */
export async function serveFastLlamaVariant(serve: FastLlamaServeRequest & {
  files: ReadonlyArray<{ repo: string; path: string; saveAs: string; sha256?: string }>;
}, onProgress?: (message: string) => void): Promise<void> {
  const status = await fastLlama({ operation: "status" }) as FastLlamaStatus | null;
  if (!status) throw new Error("Avatar llama.cpp runs only in the desktop app.");
  if (!status.installed) {
    onProgress?.("Installing Avatar llama.cpp…");
    await fastLlama({ operation: "install" });
  }
  onProgress?.("Downloading the model…");
  await fastLlama({ operation: "download", files: serve.files });
  onProgress?.("Loading the model…");
  const { files: _files, ...request } = serve;
  await fastLlama({ operation: "serve", request });
}

/**
 * A local Ollama model within the smaller of the profile's `maxVramGb` and this computer's
 * GPU memory budget, when Avatar did not start the server with that budget. Extra layers
 * run from system RAM.
 */
export async function prepareVramCappedOllamaModel(model: string, maxVramGb?: number): Promise<string> {
  const result = invoke<string>("assistant_desktop_ollama_vram_capped_model", { model, maxVramGb: maxVramGb ?? null });
  return result ? await result : model;
}

export async function installOllama(): Promise<boolean> {
  const result = invoke<void>("assistant_desktop_ollama_install");
  if (!result) {
    return false;
  }
  await result;
  return true;
}

export interface NativeOllamaDeleteModelResult {
  removed: string[];
  status: NativeOllamaStatus;
}

export async function deleteOllamaModel(model: string): Promise<NativeOllamaDeleteModelResult | null> {
  return invoke<NativeOllamaDeleteModelResult>("assistant_desktop_ollama_delete_model", { model });
}

export async function pullOllamaModel(model: string): Promise<boolean> {
  const result = invoke<void>("assistant_desktop_ollama_pull", { model });
  if (!result) {
    return false;
  }
  await result;
  return true;
}

export const subscribeOllamaProgress = sharedNativeEvent<NativeOllamaProgress>("assistant://ollama-progress");

export async function getHermesStatus(): Promise<NativeHermesStatus | null> {
  return invoke<NativeHermesStatus>("assistant_desktop_hermes_status");
}

export function createTauriHermesManagementAdapter(options: {
  hostDeviceId: string;
  version: string;
  selectedModel?: () => string;
  modelCatalog?: HermesDashboardManagementOptions["modelCatalog"];
  assignModelPurpose?: HermesDashboardManagementOptions["assignModelPurpose"];
  executeRoleTurn?: HermesDashboardManagementOptions["executeRoleTurn"];
}): HermesDashboardManagementAdapter {
  const tauriFetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const requestHeaders = new Headers(init?.headers);
    const request = invoke<unknown>("assistant_desktop_hermes_management_request", {
      method: init?.method ?? "GET",
      path: url.pathname,
      profile: url.searchParams.get("profile"),
      body: init?.body ? JSON.parse(String(init.body)) : null,
      idempotencyKey: requestHeaders.get("idempotency-key"),
    });
    if (!request) throw new Error("Hermes management is available only in the Tauri desktop shell.");
    const payload = await request;
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  return new HermesDashboardManagementAdapter({
    baseUrl: "http://127.0.0.1",
    token: "tauri-owner-bound",
    hostDeviceId: options.hostDeviceId,
    version: options.version,
    fetch: tauriFetch,
    gatewayProbe: probeHermesGateway,
    gatewayControl: controlHermesGateway,
    modelCatalog: options.modelCatalog,
    assignModelPurpose: options.assignModelPurpose,
    executeRoleTurn: options.executeRoleTurn,
    profileMessagingProbe: async () => {
      const status = await new TauriHermesHarnessAdapter(() => options.selectedModel?.()).companionStatus();
      return { version: 1, supported: status.status === "ok" && status.capability?.profileMessaging === true,
        isolatedModels: status.capability?.isolatedModels === true, localWorkerOnly: true };
    },
    localModelStatus: async (profileId) => {
      const result = await new TauriHermesHarnessAdapter(() => options.selectedModel?.())
        .manageModels({ operation: "profile_model_status", profileId });
      const { hideOllamaCopies } = await import("./localModelCatalog.js");
      return result.modelStatus ? hideOllamaCopies(result.modelStatus)
        : { supported: false, provider: "ollama", availableModels: [], reason: result.reason };
    },
    configureLocalModel: async (profileId, connectionId, model, expectedRevision) => {
      // Every profile model change (this computer or a paired device) passes here.
      // An Ollama model is downloaded if needed and checked at Hermes' 64K context.
      if (connectionId === "ollama") {
        const { prepareLocalModelReference } = await import("./localModelCatalog.js");
        await prepareLocalModelReference({ version: 1, provider: "ollama", connectionId, model });
      }
      const result = await new TauriHermesHarnessAdapter(() => options.selectedModel?.())
        .manageModels({ operation: "profile_model_configure", profileId, connectionId, model, expectedRevision });
      if (result.status === "conflict" && result.profile) throw new HermesProfileRevisionConflictError(harnessEditableProfileSchema.parse(result.profile));
      if (result.status !== "ok" || !result.modelStatus) throw new Error(result.reason ?? "Hermes could not save the profile model.");
      const { hideOllamaCopies } = await import("./localModelCatalog.js");
      return hideOllamaCopies(result.modelStatus);
    },
  });
}

export type NativeHermesGatewayEvent = {
  type: "gateway.connected" | "gateway.disconnected" | "wake.detected" | "voice.transcript" | "voice.partial" | "voice.status" | "voice.level" | "voice.barge_in";
  sessionId?: string;
  payload?: Record<string, unknown>;
};

export async function probeHermesGateway(
  method: "voice.toggle" | "wake.status",
  params: Record<string, unknown>,
): Promise<unknown> {
  const result = invoke<unknown>("assistant_desktop_hermes_gateway_probe", { method, params });
  if (!result) throw new Error("Hermes Gateway is available only in the Tauri desktop shell.");
  return result;
}

export async function controlHermesGateway(
  method: "voice.session" | "voice.toggle" | "voice.record" | "wake.start" | "wake.stop" | "wake.resume",
  params: Record<string, unknown>,
): Promise<unknown> {
  const result = invoke<unknown>("assistant_desktop_hermes_gateway_control", { method, params });
  if (!result) throw new Error("Hermes Gateway is available only in the Tauri desktop shell.");
  return result;
}

export async function subscribeHermesGatewayEvents(
  listener: (event: NativeHermesGatewayEvent) => void,
): Promise<() => void> {
  if (!isTauriEnvironment()) return () => undefined;
  return listen<NativeHermesGatewayEvent>("assistant://hermes-gateway-event", (event) => {
    listener(event.payload);
  });
}

export async function installHermes(selectedModel?: string): Promise<NativeHermesStatus | null> {
  return invoke<NativeHermesStatus>("assistant_desktop_hermes_install", { selectedModel });
}

export async function autoUpdateHermes(): Promise<NativeHermesUpdateOutcome | null> {
  return invoke<NativeHermesUpdateOutcome>("assistant_desktop_hermes_auto_update");
}

interface NativeHermesComputerUseCapture {
  captureId: string;
  mimeType: "image/png" | "image/jpeg";
  base64: string;
  resultImage?: { assetId: string; mimeType: "image/png" | "image/jpeg" | "image/webp"; byteLength: number };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseReplyMetrics(payload: unknown): ReplyMetrics | undefined {
  if (!isRecord(payload)) return undefined;
  const metrics: ReplyMetrics = {};
  const finiteNonNegative = (value: unknown, max: number): number | undefined =>
    typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= max ? value : undefined;
  const tokensPerSecond = finiteNonNegative(payload.tokensPerSecond, 1_000_000);
  const outputTokens = finiteNonNegative(payload.outputTokens, Number.MAX_SAFE_INTEGER);
  const inputTokens = finiteNonNegative(payload.inputTokens, Number.MAX_SAFE_INTEGER);
  const durationMs = finiteNonNegative(payload.durationMs, Number.MAX_SAFE_INTEGER);
  const decodeDurationMs = finiteNonNegative(payload.decodeDurationMs, Number.MAX_SAFE_INTEGER);
  if (tokensPerSecond !== undefined) metrics.tokensPerSecond = tokensPerSecond;
  if (outputTokens !== undefined) metrics.outputTokens = Math.floor(outputTokens);
  if (inputTokens !== undefined) metrics.inputTokens = Math.floor(inputTokens);
  if (durationMs !== undefined) metrics.durationMs = Math.floor(durationMs);
  if (decodeDurationMs !== undefined) metrics.decodeDurationMs = Math.floor(decodeDurationMs);
  return Object.keys(metrics).length > 0 ? metrics : undefined;
}

/**
 * Hermes sends provider reasoning as an `agent_thought_chunk` update whose text is in
 * `content.text`. The host leaves that text out of the reply, so read it from the update.
 */
function acpThoughtText(update: unknown): string {
  const content = isRecord(update) ? update.content : undefined;
  return isRecord(content) && typeof content.text === "string" ? content.text : "";
}

async function loadHermesComputerUseCapture(captureId: string) {
  const capture = await invoke<NativeHermesComputerUseCapture>(
    "assistant_desktop_hermes_computer_use_capture",
    { captureId },
  );
  if (!capture || capture.captureId !== captureId
    || !["image/png", "image/jpeg"].includes(capture.mimeType)
    || capture.base64.length > 11_200_000
    || !/^[A-Za-z0-9+/]+={0,2}$/.test(capture.base64)) return null;
  return { dataUrl: `data:${capture.mimeType};base64,${capture.base64}`, resultImage: capture.resultImage };
}

export async function loadNativeReport(report: import("@assistant/core/conversation").MarkdownReport): Promise<Uint8Array<ArrayBuffer>> {
  if (!isTauriEnvironment()) throw new Error("Report storage requires the executing desktop.");
  const bytes = await invoke<number[]>("assistant_desktop_read_report", { report: markdownReportSchema.parse(report) });
  if (!bytes) throw new Error("Report storage is unavailable.");
  return Uint8Array.from(bytes);
}

export async function openNativeReport(report: import("@assistant/core/conversation").MarkdownReport): Promise<void> {
  if (!isTauriEnvironment()) throw new Error("Report opening needs the executing desktop host.");
  const request = invoke<void>("assistant_desktop_open_report", { report: markdownReportSchema.parse(report) });
  if (request === null) throw new Error("Report opening is unavailable on this device.");
  await request;
}

export async function loadNativeToolResultImage(image: NonNullable<NativeHermesComputerUseCapture["resultImage"]>): Promise<string | null> {
  if (!isTauriEnvironment()) return null;
  return invoke<string>("assistant_desktop_tool_result_image", { image });
}

export function hermesComputerUseCaptureId(
  update: unknown,
  computerToolCalls: Set<string>,
): string | undefined {
  if (!isRecord(update)) return undefined;
  const id = typeof update.toolCallId === "string" ? update.toolCallId : "";
  if (!id) return undefined;
  if (update.sessionUpdate === "tool_call") {
    if (typeof update.title === "string" && /^computer_use(?::|$)/.test(update.title)) {
      computerToolCalls.add(id);
    }
    return undefined;
  }
  if (update.sessionUpdate !== "tool_call_update" || !computerToolCalls.has(id)) return undefined;
  if (update.status !== "completed" && update.status !== "failed") return undefined;
  computerToolCalls.delete(id);
  if (update.status !== "completed") return undefined;
  // The native normalizer may have replaced cache paths with a verified receipt.
  // Only the matching computer-use call may turn that receipt into a live screen.
  const image = toolResultImageSchema.safeParse(
    Array.isArray(update.resultImages) ? update.resultImages[0] : undefined,
  );
  if (image.success) return `result-image:${image.data.assetId}`;
  let path: unknown;
  if (typeof update.rawOutput === "string") {
    try {
      const result: unknown = JSON.parse(update.rawOutput);
      if (isRecord(result)) {
        path = isRecord(result.meta) ? result.meta.screenshot_path : result.screenshot_path;
      }
    } catch {
      // Hermes ACP stringifies multimodal results as a Python repr, not JSON.
      // The capture summary precedes the large image payload in that repr.
      path = update.rawOutput.slice(0, 5_000)
        .match(/shareable screenshot saved to ([^)\r\n"']+)/)?.[1];
    }
  }
  if (!path && Array.isArray(update.content)) {
    for (const block of update.content) {
      const nested = isRecord(block) && isRecord(block.content) ? block.content : undefined;
      const text = nested?.text;
      if (typeof text !== "string") continue;
      path = text.match(/(?:^|\n)\s*-\s*\*\*screenshot_path:\*\*\s*([^\r\n]+)/)?.[1]
        ?? text.match(/shareable screenshot saved to ([^)\r\n"']+)/)?.[1];
      if (path) break;
    }
  }
  if (typeof path !== "string") return undefined;
  const captureId = path.split(/[\\/]/).at(-1);
  return captureId && /^computer_use_[0-9a-f]{32}\.(?:png|jpe?g)$/.test(captureId)
    ? captureId : undefined;
}

export async function subscribeHermesProgress(listener: (event: NativeHermesProgress) => void): Promise<() => void> {
  if (!isTauriEnvironment()) {
    return () => undefined;
  }
  return listen<NativeHermesProgress>("assistant://hermes-progress", (event) => {
    listener(event.payload);
  });
}

export async function getSpeechModelStatus(): Promise<NativeSpeechModelStatus | null> {
  return invoke<NativeSpeechModelStatus>("assistant_desktop_speech_status");
}

export async function installSpeechModel(): Promise<NativeSpeechModelStatus | null> {
  return invoke<NativeSpeechModelStatus>("assistant_desktop_speech_install");
}

export async function cancelSpeechModelInstall(): Promise<void> {
  await invoke<void>("assistant_desktop_speech_cancel_install");
}

export async function transcribeLocalSamples(
  sampleRate: number,
  samples: number[]
): Promise<NativeSpeechTranscript | null> {
  return invoke<NativeSpeechTranscript>("assistant_desktop_speech_transcribe", {
    sampleRate,
    samples
  });
}

export async function beginLocalSpeechPartial(): Promise<void> {
  await invoke<void>("assistant_desktop_speech_partial_begin");
}

export async function appendLocalSpeechPartial(
  sampleRate: number,
  samples: number[]
): Promise<NativeSpeechTranscript | null> {
  return invoke<NativeSpeechTranscript>("assistant_desktop_speech_partial_append", {
    sampleRate,
    samples
  });
}

export async function cancelLocalSpeechPartial(): Promise<void> {
  await invoke<void>("assistant_desktop_speech_partial_cancel");
}

export async function subscribeSpeechModelProgress(
  listener: (event: NativeSpeechModelProgress) => void
): Promise<() => void> {
  if (!isTauriEnvironment()) return () => undefined;
  return listen<NativeSpeechModelProgress>("assistant://speech-model-progress", (event) => {
    listener(event.payload);
  });
}

/** Tauri `invoke` rejects with plain strings; keep the native reason instead of a generic fallback. */
function tauriErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === "string" && error.trim()) return error;
  return fallback;
}

export class TauriHermesHarnessAdapter implements HarnessAdapter {
  readonly metadata = {
    id: "hermes",
    name: "Hermes",
    hosting: "desktop" as const,
    capabilities: {
      sessions: true,
      sessionLoad: true,
      streaming: true,
      cancellation: true,
      permissions: true,
      toolBroker: true,
      crashRecovery: true,
      contextCompression: true,
      memory: true,
    }
  };
  private readonly sessions = new Map<string, { sessionId: string; cwd?: string; metadata?: Record<string, unknown> }>();
  private toolBroker?: ToolBrokerConfiguration;
  private readonly eventSubscribers = new Set<(event: NativeHarnessEvent) => void>();
  private eventSubscription?: Promise<() => void>;

  /** The approvals teammates waited on at the last read; an answer names exactly one of them. */
  private readonly teammateApprovals = new Map<string, { deliveryId: string; profileId: string; promptId: string; generation: number }>();

  private async subscribeNativeEvents(listener: (event: NativeHarnessEvent) => void): Promise<() => void> {
    this.eventSubscribers.add(listener);
    this.eventSubscription ??= listen<NativeHarnessEvent>("assistant://harness-event", event => {
      for (const subscriber of this.eventSubscribers) subscriber(event.payload);
    });
    try { await this.eventSubscription; } catch (error) { this.eventSubscribers.delete(listener); this.eventSubscription = undefined; throw error; }
    return () => {
      this.eventSubscribers.delete(listener);
      if (!this.eventSubscribers.size) {
        void this.eventSubscription?.then(unsubscribe => unsubscribe());
        this.eventSubscription = undefined;
      }
    };
  }

  private async companionControl(operation: "status" | "configuration" | "session" | "admit" | "result", body?: unknown): Promise<CompanionStatus & { sessionId?: string }> {
    await this.startWithModel(undefined);
    const pending = invoke<unknown>("assistant_desktop_hermes_management_request", {
      method: operation === "status" ? "GET" : operation === "configuration" ? "PUT" : "POST",
      path: `/assistant/companion/${operation}`, profile: null, body: body ?? null, idempotencyKey: null,
    });
    if (!pending) return { status: "unavailable" };
    const result = await pending.catch((error: unknown) => {
      if (error === "COMPANION_GATEWAY_UNAVAILABLE") throw new CompanionGatewayUnavailableError();
      throw error;
    });
    if (!isRecord(result) || !["ok", "busy", "unsupported", "unavailable", "foreign"].includes(String(result.status))) {
      return { status: "unsupported" };
    }
    return result as CompanionStatus & { sessionId?: string };
  }

  async readBotChatHistory(sessionId: string, afterSeq = 0) {
    const prefix = "profile/assistant-companion/";
    if (!sessionId.startsWith(prefix)) return undefined;
    const result = await this.manageModels({ operation: "bot_chat_history_read", sessionId: sessionId.slice(prefix.length),
      ...(afterSeq > 0 ? { afterSeq } : {}) });
    if (result.status === "unsupported") return undefined;
    if (result.status !== "ok") throw new Error("Hermes could not read its Bot Chat history.");
    return result.botHistory;
  }

  async readTeammateApprovals(deliveries: readonly { deliveryId: string; profileId: string }[]) {
    const result = await this.manageModels({ operation: "bot_approvals_read", deliveries: [...deliveries] });
    if (result.status !== "ok" || !result.botApprovals) throw new Error("Hermes could not read its teammates' approvals.");
    this.teammateApprovals.clear();
    return result.botApprovals.map(({ deliveryId, profileId, promptId, generation, command, description, choices }) => {
      const permissionRequestId = `${TEAMMATE_APPROVAL_PREFIX}${promptId}`;
      this.teammateApprovals.set(permissionRequestId, { deliveryId, profileId, promptId, generation });
      return { deliveryId, permissionRequestId, title: "Tool approval", description, command: command || null,
        allowSession: choices.includes("session"), allowAlways: choices.includes("always") };
    });
  }

  async manageModels(command: import("@assistant/adapters/browser").HermesModelsCommand): Promise<import("@assistant/adapters/browser").HermesModelsResult> {
    // Management reads (status, OAuth, profile list) must remain
    // reachable when the active model provider cannot resolve. Starting the
    // harness is best-effort; the native models plugin does not need it.
    try {
      await this.startWithModel(undefined);
    } catch (error) {
      const reason = tauriErrorMessage(error, "Hermes harness could not start.");
      const readOnly = ["status", "refresh", "profiles_list", "profile_read", "profile_model_status", "approvals_read",
        "oauth_start", "oauth_poll", "oauth_cancel", "connect", "disconnect",
        "local_runtime_status", "local_runtime_auto_plan", "role_routing_status", "bot_chat_history_read", "bot_approvals_read", "strata_status",
        "local_engines_list", "local_engine_probe"].includes(command.operation);
      if (!readOnly) {
        return { status: "unavailable", reason, nextAction: "Sign in again" };
      }
    }
    try {
      const pending = invoke<unknown>("assistant_desktop_hermes_management_request", {
        method: "POST", path: "/assistant/models/control", profile: null, body: command, idempotencyKey: null,
      });
      const result = await pending;
      if (!isRecord(result) || !["ok", "busy", "unsupported", "unavailable", "conflict"].includes(String(result.status))) {
        return { status: "unsupported", reason: "Hermes did not return a model-settings result. Open Model accounts to sign in or choose another model." };
      }
      // Profile edits from any device are published like local edits so every roster reflects them.
      if (result.status === "ok" && (
        command.operation === "profile_create" || command.operation === "profile_save" || command.operation === "profile_delete"
      )) {
        void this.onProfileChange?.(command.profileId);
      }
      return result as unknown as import("@assistant/adapters/browser").HermesModelsResult;
    } catch (error) {
      return {
        status: "unavailable",
        reason: tauriErrorMessage(error, "Hermes model settings are unavailable."),
        nextAction: "Sign in again",
      };
    }
  }

  companionStatus(): Promise<CompanionStatus> { return this.companionControl("status"); }
  configureCompanion(configuration: CompanionConfiguration): Promise<CompanionStatus> {
    return this.companionControl("configuration", configuration);
  }
  async resolveCompanionSession(options: SessionOptions): Promise<SessionId | undefined> {
    const status = await this.companionStatus();
    if (!status.enabled) return undefined;
    if (status.status !== "ok" || !(status.capability?.profileMessaging || status.capability?.nativeConversation === 1)) throw new Error("This Hermes release cannot run the configured companion. Disable the feature to restore ordinary chat.");
    const original = options.metadata?.assistantConversationId;
    if (status.capability?.nativeConversation === 1 && (typeof original !== "string" || !original)) throw new Error("Native companion preparation requires the original conversation identity.");
    const expected = options.metadata?.harnessSessionId;
    const result = await this.companionControl("session", { ...(options.cwd ? { cwd: options.cwd } : {}),
      ...(typeof original === "string" ? { conversationId: original } : {}),
      ...(typeof expected === "string" && expected.startsWith("companion:") ? { expectedSessionId: expected.slice(10) } : {}) });
    if (result.status !== "ok" || typeof result.sessionId !== "string" || !result.sessionId.startsWith("companion:")) throw new Error("The companion profile is unavailable or owned by another session.");
    this.sessions.set(result.sessionId, { sessionId: result.sessionId, cwd: options.cwd,
      metadata: { ...options.metadata, ...(status.capability?.nativeConversation === 1 ? { nativeConversation: 1 } : {}) } });
    return result.sessionId;
  }
  async subscribeTurnNotices(listener: (notice: HarnessTurnNotice) => void | Promise<void>): Promise<() => void> {
    return this.subscribeNativeEvents(event => {
      const notice = nativeTurnNotice(event);
      if (notice) void Promise.resolve(listener(notice)).catch(() => undefined);
    });
  }
  async subscribeBackgroundTurns(listener: (turn: HarnessBackgroundTurn) => void | Promise<void>): Promise<() => void> {
    return this.subscribeNativeEvents(event => {
      if (event.kind !== "background_turn") return;
      const turn = nativeBackgroundTurn(event);
      if (!turn) return;
      void (async () => {
        if (turn.event?.kind === "permission" && turn.event.permissionRequestId.startsWith("hermes-native-work-v1:")) {
          // A delivery acknowledgement extends Hermes' wait; it is not a
          // decision. Keep the question visible if the host cannot confirm it.
          // Any later answer still requires native, action-bound settlement.
          await nativeWorkPermissionControl(turn.event.permissionRequestId, "received").catch(() => undefined);
        }
        await listener(turn);
      })().catch(() => undefined);
    });
  }
  async admitBackgroundTurn(turn: Pick<HarnessBackgroundTurn, "deliveryId" | "sourceSessionId"> & { conversationId: string; runId: string }): Promise<void> {
    if (turn.sourceSessionId.startsWith("profile/")) return;
    const result = await this.companionControl("admit", turn);
    if (result.status !== "ok") throw new Error("Hermes did not admit the recorded worker task.");
  }
  async acknowledgeBackgroundResult(turn: Pick<HarnessBackgroundTurn, "deliveryId" | "sourceSessionId"> & { conversationId: string; runId: string }): Promise<void> {
    if (turn.sourceSessionId.startsWith("profile/")) return;
    const result = await this.companionControl("result", turn);
    if (result.status !== "ok") throw new Error("The task is saved, but Hermes has not confirmed delivery of its result.");
  }

  constructor(
    private readonly selectedModel: () => string | undefined,
    private readonly onProfileChange?: (profileId: string) => Promise<void> | undefined,
  ) {}

  async doctor(): Promise<HarnessStatus> {
    const status = await getHermesStatus();
    if (!status) {
      return {
        ready: false,
        installed: false,
        message: "Hermes status is available only in the Tauri desktop shell.",
        missingSetup: ["tauri"]
      };
    }
    return {
      ready: status.status === "ready",
      installed: status.installed,
      version: status.version ?? undefined,
      message: status.message,
      missingSetup: status.missingSetup
    };
  }

  async diagnostics(): Promise<HarnessDiagnostics> {
    const status = await this.doctor();
    return {
      healthy: status.ready,
      running: status.ready,
      recoverable: status.installed,
      details: {
        harness: this.metadata.id,
        version: status.version,
        missingSetup: status.missingSetup,
        toolBrokerConfigured: Boolean(this.toolBroker)
      }
    };
  }

  async *install(signal: AbortSignal): AsyncIterable<HarnessEvent> {
    yield* streamOperation<NativeHermesProgress, HarnessEvent>(
      (listener) => subscribeHermesProgress(listener),
      async () => {
        const status = await installHermes(this.selectedModel());
        if (!status || status.status !== "ready") {
          throw new Error(status?.message ?? "Hermes installation is unavailable.");
        }
      },
      (event) => ({
        kind: "install",
        step: event.step,
        status: event.status,
        message: event.message
      }),
      signal
    );
  }

  async start(): Promise<void> {
    await this.startWithModel(this.selectedModel());
  }

  // Management uses the native profile's binding. A WebView's default picker
  // value is not authorization to change that binding while reading settings.
  private async startWithModel(selectedModel: string | undefined): Promise<void> {
    const result = invoke<void>("assistant_desktop_harness_start", {
      selectedModel
    });
    if (!result) {
      throw new Error("Hermes harness is available only in the Tauri desktop shell.");
    }
    await result;
  }

  async recover(): Promise<void> {
    await this.start();
  }

  async configureToolBroker(configuration: ToolBrokerConfiguration): Promise<void> {
    if (configuration.kind !== "stdio" || !configuration.command.trim()) {
      throw new Error("Hermes requires a configured stdio Fabric MCP broker.");
    }
    this.toolBroker = {
      ...configuration,
      args: [...configuration.args],
      environmentSecretRefs: configuration.environmentSecretRefs
        ? { ...configuration.environmentSecretRefs }
        : undefined
    };
  }

  async listSessions(): Promise<HarnessSession[]> {
    return [...this.sessions.values()];
  }

  async createSession(options: SessionOptions): Promise<SessionId> {
    const profile = options.metadata?.profileId;
    const result = invoke<string>("assistant_desktop_harness_create_session", { cwd: options.cwd,
      ...(typeof profile === "string" ? { profile } : {}) });
    if (!result) {
      throw new Error("Hermes harness is available only in the Tauri desktop shell.");
    }
    const sessionId = await result;
    this.sessions.set(sessionId, { sessionId, cwd: options.cwd, metadata: options.metadata });
    return sessionId;
  }

  async loadSession(sessionId: SessionId, options?: Pick<SessionOptions, "cwd">): Promise<HarnessSession> {
    if (!sessionId.trim()) {
      throw new Error("Hermes session id is required.");
    }
    const session = { ...(this.sessions.get(sessionId) ?? { sessionId, cwd: options?.cwd }) };
    if (options?.cwd && session.cwd && options.cwd !== session.cwd) {
      throw new Error("Hermes session working directory changed unexpectedly.");
    }
    if (options?.cwd) session.cwd = options.cwd;
    const result = invoke<string>("assistant_desktop_harness_create_session", { sessionId, cwd: session.cwd });
    if (!result) throw new Error("Hermes harness is available only in the Tauri desktop shell.");
    const confirmedSessionId = await result;
    const canonicalCompanionUpgrade = sessionId.startsWith("profile/assistant-companion/")
      && typeof confirmedSessionId === "string"
      && confirmedSessionId.startsWith("profile/assistant-companion/")
      && confirmedSessionId.length > "profile/assistant-companion/".length;
    if (confirmedSessionId !== sessionId && !canonicalCompanionUpgrade) {
      throw new Error("Hermes did not confirm the requested session.");
    }
    session.sessionId = confirmedSessionId;
    // Record confirmed lookups only; leave prior metadata intact on failure.
    this.sessions.set(confirmedSessionId, session);
    return session;
  }

  async subscribeCompletions(listener: (completion: HarnessCompletion) => void | Promise<void>): Promise<() => void> {
    return this.subscribeNativeEvents(event => {
      if (event.kind !== "background_completion") return;
      const completion = nativeHarnessCompletion(event);
      if (completion) void Promise.resolve(listener(completion)).catch(() => undefined);
    });
  }

  async acknowledgeCompletion(completion: HarnessCompletion): Promise<void> {
    if (!completion.chatResult || completion.sessionId.startsWith("profile/")) return;
    const pending = invoke<unknown>("assistant_desktop_hermes_management_request", {
      method: "POST", path: "/assistant/companion/acknowledge_chat_completion", profile: null,
      body: { conversationId: completion.chatResult.conversationId, deliveryId: completion.deliveryId }, idempotencyKey: null,
    });
    const result = pending ? await pending : undefined;
    if (!isRecord(result) || result.status !== "acknowledged") throw new Error("The native chat completion was not acknowledged.");
  }

  async *prompt(sessionId: SessionId, input: HarnessInput, signal: AbortSignal): AsyncIterable<HarnessEvent> {
    yield* this.streamTurn(sessionId, input, signal, false);
  }

  async *observeHumanTurn(sessionId: SessionId, identity: { requestId: string; conversationId: string }, signal: AbortSignal): AsyncIterable<HarnessEvent> {
    const status = await this.companionStatus();
    if (status.status !== "ok" || status.capability?.nativeConversation !== 1 || !sessionId.startsWith("companion:") || sessionId.length <= 10) {
      throw new HarnessOutcomeUnknownError();
    }
    yield* this.streamTurn(sessionId, { ...identity, text: "" }, signal, true);
  }

  private async *streamTurn(sessionId: SessionId, input: HarnessInput, signal: AbortSignal, observing: boolean): AsyncIterable<HarnessEvent> {
    let streamedText = "";
    let completedText = "";
    let nativeHumanOutcome = false;
    let turnMetrics: ReplyMetrics | undefined;
    const nativeConversation = observing || this.sessions.get(sessionId)?.metadata?.nativeConversation === 1;
    const computerToolCalls = new Set<string>();
    const permissionLifecycle = new HermesAcpPermissionLifecycle();
    const events = streamOperation<NativeHarnessEvent, HarnessEvent, void>(
      async (listener) => listen<NativeHarnessEvent>("assistant://harness-event", (event) => {
        if (event.payload.requestId === input.requestId && event.payload.sessionId === sessionId) {
          listener(event.payload);
        }
      }),
      async () => {
        const result = observing
          ? invoke<unknown>("assistant_desktop_harness_observe_human", { sessionId, requestId: input.requestId, conversationId: input.conversationId })
          : invoke<unknown>("assistant_desktop_harness_prompt", {
            sessionId, cwd: this.sessions.get(sessionId)?.cwd, input: input.text, requestId: input.requestId,
            ...(input.conversationId ? { conversationId: input.conversationId } : {}),
            ...(input.assistantContext ? { conversationPersona: "avatar-companion-v1", conversationContext: { ...input.assistantContext, conversationId: input.conversationId } } : {}),
            ...(input.modelOverride ? { modelOverride: input.modelOverride } : {}),
          });
        if (!result) {
          throw new Error("Hermes harness is available only in the Tauri desktop shell.");
        }
        try {
          const value = await result;
          if (!observing && typeof value === "string") completedText = value;
          else {
            if (!isRecord(value) || value.nativeHumanOutcome !== 1
              || value.requestId !== input.requestId || value.conversationId !== input.conversationId
              || value.sessionId !== sessionId || !sessionId.startsWith("companion:")
              || !["settled", "cancelled", "failed"].includes(String(value.status)) || typeof value.reply !== "string") {
              throw new HarnessOutcomeUnknownError();
            }
            nativeHumanOutcome = true;
            if (value.status === "cancelled" || value.status === "failed") throw new HarnessNativeHumanOutcomeError(value.status);
            completedText = value.reply;
            if (!completedText.trim()) throw new HarnessNativeHumanOutcomeError("failed");
          }
        }
        catch (error) {
          if (error === "NATIVE_CONVERSATION_UNSETTLED") throw new HarnessOutcomeUnknownError();
          if (error === "COMPANION_GATEWAY_UNAVAILABLE") throw new CompanionGatewayUnavailableError();
          throw error;
        }
      },
      (event): HarnessEvent => {
        const text = event.text ?? "";
        if (permissionLifecycle.observe(event.kind, event.payload)) {
          // The approval request/decision is already projected independently.
          // Retain its lifecycle event without materializing another tool part.
          return { kind: "session", requestId: event.requestId, sessionId: event.sessionId, payload: event.payload };
        }
        const fabricProgress = normalizeFabricToolProgress(event.payload);
        if (fabricProgress) {
          return {
            kind: "tool",
            requestId: event.requestId,
            sessionId: event.sessionId,
            payload: fabricProgress,
          };
        }
        if (event.kind === "agent_message_chunk") {
          streamedText += text;
          return { kind: "message", requestId: event.requestId, sessionId: event.sessionId, text, payload: event.payload };
        }
        if (event.kind === "metrics") {
          const parsed = parseReplyMetrics(event.payload);
          if (parsed) turnMetrics = parsed;
          return { kind: "session", requestId: event.requestId, sessionId: event.sessionId, payload: event.payload };
        }
        if (event.kind === "agent_thought_chunk") {
          return { kind: "thought", requestId: event.requestId, sessionId: event.sessionId, text: acpThoughtText(event.payload), payload: event.payload };
        }
        if (event.kind === "permission_request") {
          const permissionRequestId = nativePermissionRequestId(event.requestId, event.payload);
          return { kind: "permission", requestId: event.requestId, sessionId: event.sessionId, permissionRequestId, payload: event.payload };
        }
        if (event.kind.includes("tool")) {
          return { kind: "tool", requestId: event.requestId, sessionId: event.sessionId, payload: event.payload };
        }
        const compaction = normalizeHermesCompaction(event.payload);
        if (compaction) {
          return {
            kind: "compaction",
            requestId: event.requestId,
            sessionId: event.sessionId,
            payload: compaction,
          };
        }
        return { kind: "session", requestId: event.requestId, sessionId: event.sessionId, payload: event.payload };
      },
      signal,
      nativeConversation ? undefined : async () => { await this.cancel(input.requestId); }
    );
    try {
      for await (const event of events) {
        if (event.kind === "permission" && event.permissionRequestId.startsWith("hermes-native-work-v1:")) {
          await nativeWorkPermissionControl(event.permissionRequestId, "received");
        }
        yield event;
        if (event.kind === "tool") {
          const captureId = hermesComputerUseCaptureId(event.payload, computerToolCalls);
          if (captureId) {
            try {
              const saved = toolResultImageSchema.safeParse(
                isRecord(event.payload) && Array.isArray(event.payload.resultImages) ? event.payload.resultImages[0] : undefined,
              );
              const savedUrl = saved.success ? await loadNativeToolResultImage(saved.data).catch(() => null) : null;
              const capture = savedUrl && saved.success
                ? { dataUrl: savedUrl, resultImage: saved.data }
                : captureId.startsWith("computer_use_") ? await loadHermesComputerUseCapture(captureId) : null;
              if (!capture) throw new Error("Saved capture unavailable.");
              if (capture) yield {
                kind: "screen",
                requestId: input.requestId,
                sessionId,
                captureId,
                dataUrl: capture.dataUrl,
                resultImage: capture.resultImage,
                toolCallId: isRecord(event.payload) && typeof event.payload.toolCallId === "string" ? event.payload.toolCallId : undefined,
              };
            } catch {
              // Preserve the actual tool outcome, but do not silently lose its image.
              yield { kind: "tool", requestId: input.requestId, sessionId,
                payload: { sessionUpdate: "tool_call_update", status: "completed",
                  toolCallId: isRecord(event.payload) ? event.payload.toolCallId : undefined,
                  summary: "Capture completed, but its image could not be saved on this device." } };
            }
          }
        }
      }
    } catch (error) {
      // UI disposal detaches this observer. Only an explicit, receipt-confirmed
      // cancel may interrupt the original native turn.
      if (nativeConversation && signal.aborted && !(error instanceof HarnessNativeHumanOutcomeError)) {
        throw new HarnessOutcomeUnknownError();
      }
      throw error;
    }
    yield {
      kind: "complete",
      requestId: input.requestId,
      sessionId,
      text: completedText || streamedText,
      ...(nativeHumanOutcome ? { nativeHumanOutcome: true } : {}),
      ...(turnMetrics ? { metrics: turnMetrics } : {}),
    };
  }

  async respondToPermission(requestId: string, decision: PermissionDecision): Promise<void> {
    if (requestId.startsWith(TEAMMATE_APPROVAL_PREFIX)) {
      const request = this.teammateApprovals.get(requestId);
      const choice = hermesApprovalChoice(decision);
      if (!request || !choice) throw new Error("This teammate no longer waits for that approval.");
      const result = await this.manageModels({ operation: "bot_approval_answer", ...request, choice });
      if (result.status !== "ok") throw new Error("Hermes did not confirm this teammate's approval.");
      return;
    }
    if (requestId.startsWith("hermes-native-work-v1:")) {
      const choice = hermesApprovalChoice(decision);
      if (!choice) throw new Error("Native Hermes work supports only an offered approval choice.");
      await nativeWorkPermissionControl(requestId, "answer", { choice });
      return;
    }
    // ACP JSON-RPC ids are scoped to the current Hermes process. The durable
    // conversation id includes the prompt id so a restarted process can reuse
    // the same numeric RPC id without colliding with an earlier approval.
    const separator = requestId.lastIndexOf(":");
    const promptRequestId = requestId.slice(0, separator);
    const rawId = requestId.slice(separator + 1);
    const numericId = Number(rawId);
    if (separator <= 0 || !promptRequestId.trim() || !Number.isSafeInteger(numericId) || String(numericId) !== rawId) {
      throw new Error("Hermes permission request id is invalid.");
    }
    const result = invoke<void>("assistant_desktop_harness_respond_permission", {
      requestId: numericId,
      promptRequestId,
      decision
    });
    if (!result) {
      throw new Error("Hermes harness is available only in the Tauri desktop shell.");
    }
    await result;
  }

  async cancel(requestId: string, context?: { sessionId: SessionId; conversationId: string }): Promise<void | { nativeHumanOutcome: true }> {
    const result = invoke<unknown>("assistant_desktop_harness_cancel", { requestId,
      ...(context?.sessionId.startsWith("companion:") ? context : {}) });
    if (!result) {
      throw new Error("Hermes harness is available only in the Tauri desktop shell.");
    }
    const value = await result;
    if (value == null) return;
    if (!context?.sessionId.startsWith("companion:") || !isRecord(value) || value.nativeHumanOutcome !== 1
      || value.requestId !== requestId || value.conversationId !== context.conversationId
      || value.sessionId !== context.sessionId || value.status !== "cancelled") {
      throw new Error("The original turn cancellation was not confirmed.");
    }
    return { nativeHumanOutcome: true };
  }

  async memoryStatus(): Promise<MemoryProviderStatus> {
    const result = await this.controlMemory({ kind: "status" });
    return result.status;
  }

  async readPersona(): Promise<PersonaControlResult> {
    return this.personaControl("GET");
  }

  async replacePersona(request: { content: string; expectedRevision: string }): Promise<PersonaControlResult> {
    if (new TextEncoder().encode(request.content).length > 65536 || !/^sha256:[a-f0-9]{64}$/.test(request.expectedRevision)) {
      throw new Error("Persona replacement is invalid.");
    }
    return this.personaControl("PUT", request);
  }

  private async personaControl(method: "GET" | "PUT", body?: { content: string; expectedRevision: string }): Promise<PersonaControlResult> {
    await this.startWithModel(undefined);
    const pending = invoke<unknown>("assistant_desktop_hermes_management_request", {
      method, path: "/assistant/persona", profile: null, body: body ?? null, idempotencyKey: null,
    });
    if (!pending) throw new Error("Hermes persona control requires the desktop shell.");
    const value = await pending as PersonaControlResult;
    if (!value || !["ok", "conflict", "invalid", "unavailable", "unsupported"].includes(value.status)
      || value.activation !== "new_sessions" || value.conflictScope !== "assistant_actor") throw new Error("Hermes persona response is invalid.");
    if (value.status === "ok" || value.status === "conflict") {
      const s = value.snapshot;
      if (!s || typeof s.exists !== "boolean" || typeof s.content !== "string" || new TextEncoder().encode(s.content).length > 65536
        || !/^sha256:[a-f0-9]{64}$/.test(s.revision) || s.capability?.version !== 1
        || s.capability.conflictScope !== "assistant_actor" || s.capability.maxBytes !== 65536) throw new Error("Hermes persona snapshot is invalid.");
    }
    return value;
  }

  async controlMemory(request: MemoryControlRequest): Promise<MemoryControlResult> {
    const validated = memoryControlRequestSchema.parse(request);
    const result = invoke<unknown>("assistant_desktop_harness_memory", { request: validated });
    if (!result) {
      throw new Error("Hermes memory is available only in the Tauri desktop shell.");
    }
    return memoryControlResultSchema.parse(await result);
  }

  async stop(): Promise<void> {
    await invoke<void>("assistant_desktop_harness_stop");
  }
}

async function* streamOperation<TNative, TEvent, TResult = void>(
  subscribe: (listener: (event: TNative) => void) => Promise<() => void>,
  run: () => Promise<TResult>,
  map: (event: TNative) => TEvent,
  signal: AbortSignal,
  cancel?: () => Promise<void>
): AsyncIterable<TEvent> {
  const queued: TNative[] = [];
  let wake: (() => void) | undefined;
  let complete = false;
  let failure: unknown;
  const unlisten = await subscribe((event) => {
    queued.push(event);
    wake?.();
  });
  const onAbort = () => {
    void cancel?.();
    wake?.();
  };
  signal.addEventListener("abort", onAbort, { once: true });
  void run().catch((error) => {
    failure = error;
  }).finally(() => {
    complete = true;
    wake?.();
  });
  try {
    while (!complete || queued.length > 0) {
      if (signal.aborted) {
        throw new DOMException("Operation aborted", "AbortError");
      }
      const event = queued.shift();
      if (event) {
        yield map(event);
        continue;
      }
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
      wake = undefined;
    }
    if (failure) {
      throw failure;
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
    unlisten();
  }
}

export function nativePermissionRequestId(promptRequestId: string, payload: unknown): string {
  if (isRecord(payload) && typeof payload.id === "string" && payload.id.startsWith("hermes-native-work-v1:")) {
    const binding = parseNativeWorkPermissionId(payload.id);
    if (promptRequestId !== `bot:${binding.deliveryId}` || !isRecord(payload.params)
        || payload.params.nativeWorkDeliveryId !== binding.deliveryId) {
      throw new Error("The native permission does not belong to this work delivery.");
    }
    return payload.id;
  }
  if (typeof payload === "object" && payload && "id" in payload) {
    const rpcId = (payload as { id: unknown }).id;
    if (typeof rpcId === "number" && Number.isSafeInteger(rpcId)) {
      return `${promptRequestId}:${rpcId}`;
    }
  }
  throw new Error("Hermes permission event did not include a request id.");
}

const TEAMMATE_APPROVAL_PREFIX = "hermes-teammate-approval:";

function hermesApprovalChoice(decision: PermissionDecision): string | undefined {
  if (decision.outcome === "cancelled") return decision.optionId === undefined ? "deny" : undefined;
  return new Map([["allow_once", "once"], ["allow_session", "session"], ["allow_always", "always"], ["deny_once", "deny"]])
    .get(decision.optionId ?? "");
}

function parseNativeWorkPermissionId(id: string): { deliveryId: string; nativeRequestId: string } {
  const match = /^hermes-native-work-v1:([a-f0-9]{64}):(srq-[a-f0-9]{12})$/.exec(id);
  if (!match) throw new Error("The native Hermes work permission id is invalid.");
  return { deliveryId: match[1]!, nativeRequestId: match[2]! };
}

async function nativeWorkPermissionControl(id: string, operation: "received" | "answer", result?: { choice: string }): Promise<void> {
  const binding = parseNativeWorkPermissionId(id);
  const pending = invoke<unknown>("assistant_desktop_hermes_management_request", {
    method: "POST", path: "/assistant/native/work", profile: null, idempotencyKey: null,
    body: { version: 1, operation, ...binding, ...(result ? { result } : {}) },
  });
  if (!pending) throw new Error("Native Hermes work permissions require the desktop host.");
  const response = await pending;
  if (!isRecord(response) || response.deliveryId !== binding.deliveryId
      || (operation === "answer" ? response.status !== "answered" || response.resolved !== true
        : response.status !== "active" || response.acknowledged !== true)) {
    throw new Error("Hermes did not confirm this permission; inspect the current task before retrying.");
  }
}

export function isTauriEnvironment(): boolean {
  const candidate = window as Window & {
    __TAURI__?: unknown;
    __TAURI_INTERNALS__?: unknown;
    __TAURI_IPC__?: unknown;
  };
  return Boolean(candidate.__TAURI_INTERNALS__ || candidate.__TAURI_IPC__ || candidate.__TAURI__);
}

export async function nativeAppMaintenance(
  request: HostMaintenanceRequest | { action: "finalize" | "cancel"; operationId: string },
  device?: MaintenanceDevice,
): Promise<HostMaintenanceResult> {
  if (device && !device.pairingEpoch) throw new Error("Host update request requires a current pairing.");
  return hostMaintenanceResultSchema.parse(await invoke("assistant_desktop_app_maintenance", {
    request,
    actor: device ? { deviceId: device.deviceId, hostDeviceId: device.hostDeviceId, pairingEpoch: device.pairingEpoch } : null,
  }));
}

/** Native replicated-history command; keys stay in the native layer. */
export function invokeNativeHistoryReplica(request: import("@assistant/core/conversation").NativeReplicaRequest): Promise<unknown> {
  if (!isTauriEnvironment()) return Promise.reject(new Error("Replicated history requires the desktop app."));
  return tauriInvoke("assistant_desktop_history_replica", { request });
}
