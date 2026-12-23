/**
 * Replicated chat history contract: the shapes shared by the TypeScript store,
 * the native replica command and peers, plus the stream and thread id helpers.
 * The signed-log and merge rules are enforced in crates/conversation-store.
 * Example projections: packages/core/tests/fixtures/replicated-transcript/*.json.
 */

import { z } from "zod";
import { DEVICE_RUNTIME_STATE_FIELDS, deviceRuntimeStateSchema } from "../harness-fleet/protocol.js";
import { deviceIdSchema } from "../harness-fleet/identities.js";

/** Opaque identifiers. All are 1-128 character strings. */
export type DeviceId = string;
/**
 * Names one log. A device's first log has the device's own id. After its
 * database is restored from a backup, or its log forks, the same device goes on
 * in a new log, `<device id>~<suffix>`, signed by the same key. `~` never occurs
 * in a device id. The device id, key, pairings and settings do not change.
 */
export type WriterId = string;

/** The device that writes a log. */
export function writerDeviceId(writerId: WriterId): DeviceId {
  return writerId.split("~", 1)[0]!;
}
export type ConversationId = string;
/** Author-chosen UUIDv7 for a user turn or a conversation genesis node. */
export type SpineNodeId = string;
/** UUIDv7. Turns reuse their SpineNodeId as messageId; replies use the run's assistantMessageId. */
export type MessageId = string;
export type RunId = string;
/** Lowercase hex SHA-256 of canonicalJson(entry without `signature`). */
export type EntryDigest = string;
/**
 * `thread:<threadId>` or `account`. An agent's main thread id is the
 * agent id; one of its tasks is `<agentId>:task:<taskId>`. The account stream
 * carries roster events only. `providers` carries sealed cloud credentials.
 */
export type ReplicaStreamId = `thread:${string}` | "account" | "profiles" | "providers";

/** Profile templates: account-wide, replicated to every device, separate from the roster. */
export const PROFILE_TEMPLATE_STREAM_ID = "profiles" as const;

/** Sealed cloud provider credentials. The account stream stays frozen. */
export const PROVIDER_STREAM_ID = "providers" as const;

export function isReplicaStreamId(value: unknown): value is ReplicaStreamId {
  return typeof value === "string"
    && (value === "account" || value === "profiles" || value === "providers" || /^thread:.{1,128}$/u.test(value));
}

/** The default agent is the Assistant: its Hermes profile `assistant-companion`, whose main thread is `thread:assistant-companion`. */
export const DEFAULT_AGENT_ID = "assistant-companion";

/** The stream of an agent's main thread. It is never created: its first turn is its first entry. */
export function mainThreadId(agentId: string): string {
  return agentId;
}

/** The thread of a task an agent started through Hermes delegation. */
export function taskThreadId(agentId: string, taskId: string): string {
  return `${agentId}:task:${taskId}`;
}

export function threadStreamId(threadId: string): ReplicaStreamId {
  return `thread:${threadId}`;
}

/** Decimal-string 64-bit integer, as in the existing cursor/ordinal schemas. */
export type DecimalInteger = string;

/**
 * Hybrid logical clock stamped by the authoring device.
 * Total order: (wallMs, counter, deviceId) compared lexicographically, with
 * deviceId compared as a byte string.
 */
export interface HybridLogicalClock {
  /** Physical milliseconds since the Unix epoch, never decreasing on one device. */
  wallMs: number;
  /** Logical counter, reset to 0 when wallMs advances. 0..65535. */
  counter: number;
  deviceId: DeviceId;
}

/**
 * One signed, append-only entry in a per-(origin log, stream) log.
 * The unit of replication, relay, verification and idempotent apply.
 */
export interface ReplicaLogEntry {
  contract: "assistant.replica-entry/1";
  accountWorkspaceId: string;
  streamId: ReplicaStreamId;
  /** The log that carries this entry. The key of its device signs it. */
  originDeviceId: WriterId;
  /** Contiguous from 1 within (originDeviceId, streamId). */
  originSeq: DecimalInteger;
  /** Digest of the previous entry in this (origin, stream) log; null for seq 1. */
  prevDigest: EntryDigest | null;
  hlc: HybridLogicalClock;
  event: ReplicatedEvent;
  /** ECDSA P-256 (ES256, base64url) by originDeviceId's roster key. */
  signature: string;
}

/** Reference to an entry, used in ACKs and diagnostics. */
export interface ReplicaEntryRef {
  streamId: ReplicaStreamId;
  originDeviceId: WriterId;
  originSeq: DecimalInteger;
  digest: EntryDigest;
}

export type ReplicatedEvent =
  | TurnEvent
  | ReplyRevisionEvent
  | RunStateEvent
  | ApprovalStateEvent
  | ConversationMetaEvent
  | TaskStartedEvent
  | MessageRemovedEvent
  | RosterAddEvent
  | RosterRevokeEvent
  | RosterRestoreEvent
  | RosterRenameEvent
  | WriterRetiredEvent
  | ProfileTemplatePutEvent
  | ProfileTemplateImportedEvent
  | ProfileTemplateRemovedEvent
  | CloudProviderPutEvent
  | CloudProviderRemovedEvent
  | ModelConfigPutEvent
  | DeviceRuntimeStateEvent
  | ModelConfigRemovedEvent;

/**
 * A user-authored spine node. Online, the home executor carries it in its own
 * log with the author's signed proposal embedded. Offline, the author carries
 * it in its own log. Both copies share nodeId.
 */
export interface TurnEvent {
  kind: "turn";
  conversationId: ConversationId;
  nodeId: SpineNodeId;
  /** Antichain of spine node ids: every spine head the author knew. */
  parents: SpineNodeId[];
  authorDeviceId: DeviceId;
  /** "system" turns are notices (including imported legacy system messages) and never run. */
  role: "user" | "system";
  /** Author HLC; drives the canonical tiebreak. Copied unchanged into an executor-carried copy. */
  authoredHlc: HybridLogicalClock;
  /** Executor named at authoring time. Only this device may answer. Null for system turns. */
  executorDeviceId: DeviceId | null;
  /** Preassigned by the author. Null for system turns. */
  runId: RunId | null;
  /** Executor epoch the author expected (today's hostEpoch of that desktop). */
  expectedExecutorEpoch: string | null;
  text: string;
  /** How the turn entered the DAG. */
  admission: "sequenced" | "offline";
  /**
   * For admission "sequenced": the author's detached ES256 signature over the
   * canonical turn body. Lets any device verify authorship of a turn carried in
   * the executor's log.
   */
  authorSignature?: string;
  /**
   * Set on the system turn an executor appends to a task's parent thread when
   * the task settles. Counts only from the device that started the task.
   */
  taskReport?: { taskId: string; state: "complete" | "error" | "cancelled" | "interrupted"; summary: string };
  /** Reports an agent's unprompted message (a system turn) hands over. */
  resultReports?: { assetId: string; byteLength: number; title: string }[];
  legacy?: LegacyImportMarker;
}

/** Per-turn token speed and usage reported by Hermes' public ACP prompt response. */
export interface ReplyMetrics {
  tokensPerSecond?: number;
  outputTokens?: number;
  inputTokens?: number;
  durationMs?: number;
}

/**
 * Single-writer register: the executor's latest content for one run's reply.
 * Highest `revision` wins; a terminal status is final.
 */
export interface ReplyRevisionEvent {
  kind: "reply_revision";
  conversationId: ConversationId;
  runId: RunId;
  /** The turn this reply answers. Replies never become spine nodes. */
  replyTo: SpineNodeId;
  messageId: MessageId;
  executorDeviceId: DeviceId;
  executorEpoch: string;
  revision: DecimalInteger;
  status: "streaming" | "final" | "cancelled" | "error";
  text: string;
  /** Same part shapes as CanonicalConversationPart in workspaceProtocol.ts. */
  parts: unknown[];
  finishReason: "stop" | "length" | "tool" | "cancelled" | "error" | null;
  /** Where this reply ran, when the executor resolved a model config. */
  route?: string;
  /** Real token speed and timing for this turn, when reported by Hermes. */
  metrics?: ReplyMetrics;
  legacy?: LegacyImportMarker;
}

/** Single-writer register by the run's executor. */
export interface RunStateEvent {
  kind: "run_state";
  conversationId: ConversationId;
  runId: RunId;
  turnNodeId: SpineNodeId;
  executorDeviceId: DeviceId;
  executorEpoch: string;
  revision: DecimalInteger;
  state:
    | "queued"
    | "running"
    | "cancelling"
    | "cancelled"
    | "complete"
    | "error"
    | "interrupted"
    /** New: the turn's ancestry diverged from the executor's harness lineage; it was never sent to the agent. */
    | "not_run_diverged";
  errorCode: string | null;
}

/** Single-writer register by the run's executor. Decisions remain commands to the executor. */
export interface ApprovalStateEvent {
  kind: "approval_state";
  conversationId: ConversationId;
  runId: RunId;
  permissionRequestId: string;
  executorDeviceId: DeviceId;
  executorEpoch: string;
  revision: DecimalInteger;
  status:
    | "pending"
    | "allowed_once"
    | "allowed_session"
    | "allowed_always"
    | "denied_once"
    | "denied_always"
    | "cancelled"
    | "expired"
    | "applied";
  approvalSubjectDigest: string;
  decidedByDeviceId: DeviceId | null;
  /** What the executor asked, so any device can show it. */
  toolCallId: string;
  title: string;
  description: string;
  command: string | null;
  /** Whether Hermes offered its session and permanent choices for this request. */
  allowSession: boolean;
  allowAlways: boolean;
  requestedAtMs: number;
  decidedAtMs: number | null;
  /** The command that decided it, so its redelivery is recognized. */
  decisionCommandId: string | null;
  decisionDigest: string | null;
}

/**
 * Starts a task thread. Only an entry whose origin is
 * `startedByDeviceId` counts; any other is stored and ignored.
 */
export interface TaskStartedEvent {
  kind: "task_started";
  /** `<agentId>:task:<taskId>`, the thread this entry is written to. */
  conversationId: ConversationId;
  taskId: string;
  title: string;
  parentThreadId: ConversationId;
  /** The parent thread's user turn the worker was handed from, when the executor verified it there. */
  parentTurnId: SpineNodeId | null;
  startedByDeviceId: DeviceId;
  /** The Hermes profile that runs the worker. Absent in entries written before it was recorded. */
  profileId?: string;
}

/**
 * A task thread's link to the turn that started it, as the native projection
 * derives it from the only valid `task_started`.
 * `startedByDeviceId` is that entry's verified origin.
 */
export interface ReplicatedTaskLink {
  taskId: string;
  parentThreadId: ConversationId;
  parentTurnId: SpineNodeId | null;
  profileId?: string;
  startedByDeviceId: DeviceId;
}

/**
 * Removes messages from the thread's transcript on every device. Any member may
 * write it and it is permanent; the signed entries stay in the log, and a removed
 * turn stays a parent of the turns after it. Builds without it store and skip it.
 */
export interface MessageRemovedEvent {
  kind: "message_removed";
  conversationId: ConversationId;
  /** 1 to 64 message ids, as the transcript shows them. */
  messageIds: string[];
}

/** Multi-writer last-writer-wins register over the entry HLC. Tasks only. */
export interface ConversationMetaEvent {
  kind: "conversation_meta";
  conversationId: ConversationId;
  field: "title" | "archived";
  value: string | boolean;
}

/** Account stream. Introduces a device key; signed by an already-trusted introducer. */
export interface RosterAddEvent {
  kind: "roster_add";
  deviceId: DeviceId;
  /** P-256 public JWK, as in deviceEnrollment.ts. */
  signingPublicKey: { kty: "EC"; crv: "P-256"; x: string; y: string };
  openrtcDeviceId: string;
  platform: "macos" | "windows" | "linux" | "ios" | "android";
  displayName: string;
  /** Digest of the signed enrollment request the introducer verified first-hand. */
  enrollmentRequestDigest: string;
}

/**
 * Account stream. Entries from `deviceId` with originSeq above the cut (per
 * stream) are quarantined. Concurrent revocations of one device use the
 * minimum cut per stream.
 */
export interface RosterRevokeEvent {
  kind: "roster_revoke";
  deviceId: DeviceId;
  cuts: LogCut[];
  /** `device_replaced` is read from older history and never written. */
  reason: "user_revoked" | "equivocation" | "lost_device" | "device_replaced";
}

/**
 * Account stream. The user allowed a revoked device again: revocations with an
 * earlier clock no longer count. A device cannot restore itself.
 */
export interface RosterRestoreEvent {
  kind: "roster_restore";
  deviceId: DeviceId;
}

/** The last accepted entry of one stream. */
export interface LogCut {
  streamId: ReplicaStreamId;
  lastAcceptedSeq: DecimalInteger;
  /** Set when the cut is for another log of the same device than the event names. */
  originDeviceId?: WriterId;
}

/**
 * Account stream, first written in a device's new log. Only the device itself
 * can retire its log. Streams without a cut stay whole and keep replicating.
 */
export interface WriterRetiredEvent {
  kind: "writer_retired";
  writerId: WriterId;
  /** Where each forked stream ends: the last entry both branches share. */
  cuts: LogCut[];
}

/** Account stream. LWW register for a device's display name. */
export interface RosterRenameEvent {
  kind: "roster_rename";
  deviceId: DeviceId;
  displayName: string;
}

/** The Hermes starting templates a profile can be created from. */
export type ProfileStartingTemplate = "general" | "research" | "coding" | "vision";

/**
 * Account-wide template, carried on the `profiles` stream. Installed local models stay on the computer that has them. Cloud API keys travel on the `providers` stream, sealed.
 */
/** The computer that runs an agent’s new turns: the first listed computer, or the fallback when the list is empty. */
export function agentExecutorDeviceId(agent: { spawnDeviceIds: readonly DeviceId[] }, fallbackDeviceId: DeviceId): DeviceId {
  return agent.spawnDeviceIds[0] ?? fallbackDeviceId;
}

/** A computer may be chosen when the config is empty, has a cloud entry, or a local model for that computer that fits. */
export function deviceMaySpawn(input: { entries?: readonly import("./modelConfigs.js").ModelConfigEntry[]; deviceId: string; localFits?: boolean }): boolean {
  const entries = input.entries ?? [];
  if (!entries.length) return true;
  if (entries.some(entry => entry.kind === "cloud")) return true;
  return entries.some(entry => entry.kind === "local" && entry.deviceId === input.deviceId) && input.localFits !== false;
}

export type AvatarReplyLength = "sentences-1-2" | "sentences-3-4" | "paragraph" | "detailed";

export interface ProfileTemplate {
  templateId: string;
  displayName: string;
  description: string;
  instructions: string;
  protected: boolean;
  /** Computers that may run this profile. Empty means any enrolled computer. */
  spawnDeviceIds: DeviceId[];
  /** The shared model config this profile runs. Missing configs fall back to `default`. */
  modelConfigId: string;
  /** Set until a desktop fills an empty description or instructions from Hermes' starting template. */
  startingTemplate: ProfileStartingTemplate | null;
  showThinking?: boolean;
  avatarReplyLength?: AvatarReplyLength;
  /**
   * GPU memory cap for this profile's local model, 1–512 GB. Missing or null
   * uses the computer's limit. Larger models offload layers to system RAM.
   */
  maxVramGb?: number | null;
  /** Marks a profile that works behind the conversation. Missing means an ordinary profile. */
  background?: ProfileBackgroundPolicy;
}

/** What a background profile does. Its template ID is the purpose. */
export type ProfileBackgroundPurpose = "curiosity" | "personality";
export const PROFILE_BACKGROUND_PURPOSES: readonly ProfileBackgroundPurpose[] = ["curiosity", "personality"];

/**
 * A profile that runs as a Hermes cron job on one desktop, only while the user
 * and every other profile are idle. Its owner is also its only spawn device.
 */
export interface ProfileBackgroundPolicy {
  purpose: ProfileBackgroundPurpose;
  enabled: boolean;
  /** The one desktop that runs the job. */
  ownerDeviceId: DeviceId;
  /** Quiet seconds required before a run is admitted, 60–3600. */
  idleSeconds: number;
  /** Minutes between attempts, 30–1440. */
  intervalMinutes: number;
}

export const BACKGROUND_IDLE_SECONDS = { min: 60, max: 3600, default: 300 } as const;
export const BACKGROUND_INTERVAL_MINUTES = { min: 30, max: 1440 } as const;

/** Why a background policy is invalid for this template, or null when it is valid. */
export function backgroundPolicyProblem(templateId: string, spawnDeviceIds: readonly string[], policy: unknown): string | null {
  if (typeof policy !== "object" || policy === null || Array.isArray(policy)) return "A background policy is an object.";
  const value = policy as Record<string, unknown>;
  const keys = Object.keys(value).sort().join(",");
  if (keys !== "enabled,idleSeconds,intervalMinutes,ownerDeviceId,purpose") return "A background policy has exactly purpose, enabled, ownerDeviceId, idleSeconds and intervalMinutes.";
  if (!PROFILE_BACKGROUND_PURPOSES.includes(value.purpose as ProfileBackgroundPurpose)) return "A background purpose is curiosity or personality.";
  if (value.purpose !== templateId) return "A background profile's ID must be its purpose.";
  if (typeof value.enabled !== "boolean") return "enabled must be true or false.";
  if (typeof value.ownerDeviceId !== "string" || !value.ownerDeviceId || value.ownerDeviceId.length > 128) return "A background profile needs its owner desktop.";
  if (spawnDeviceIds.length !== 1 || spawnDeviceIds[0] !== value.ownerDeviceId) return "A background profile runs only on its owner desktop.";
  const whole = (n: unknown, min: number, max: number) => typeof n === "number" && Number.isInteger(n) && n >= min && n <= max;
  if (!whole(value.idleSeconds, BACKGROUND_IDLE_SECONDS.min, BACKGROUND_IDLE_SECONDS.max)) return "idleSeconds is a whole number from 60 to 3600.";
  if (!whole(value.intervalMinutes, BACKGROUND_INTERVAL_MINUTES.min, BACKGROUND_INTERVAL_MINUTES.max)) return "intervalMinutes is a whole number from 30 to 1440.";
  return null;
}

/** Full-value LWW register, ordered by the enclosing entry's HLC. */
export interface ProfileTemplatePutEvent {
  kind: "profile_template_put";
  template: ProfileTemplate;
}

/** LWW tombstone; a later put may restore the template. */
export interface ProfileTemplateRemovedEvent {
  kind: "profile_template_removed";
  templateId: string;
}

/**
 * A migration import: a Hermes profile this device already had, published once. It is the lowest
 * class of template register, so any put or tombstone wins over it in every delivery order.
 */
export interface ProfileTemplateImportedEvent {
  kind: "profile_template_imported";
  template: ProfileTemplate;
}

/** Last-writer-wins register of a sealed cloud credential. The plaintext is not a field. */
export interface CloudProviderPutEvent {
  kind: "cloud_provider_put";
  providerId: string;
  label: string;
  sealed: import("./cloudProviders.js").SealedCloudProvider;
}

export interface CloudProviderRemovedEvent {
  kind: "cloud_provider_removed";
  providerId: string;
}

/** Profiles stream. A reusable model config. `default` is never removed. */
export interface ModelConfigPutEvent {
  kind: "model_config_put";
  configId: string;
  name: string;
  entries: import("./modelConfigs.js").ModelConfigEntry[];
  dynamic?: import("./modelConfigs.js").DynamicFloors;
}

export interface ModelConfigRemovedEvent {
  kind: "model_config_removed";
  configId: string;
}

/** Profiles stream. Only the origin device can publish its runtime state. */
export const deviceRuntimeStateEventSchema = z.object({
  kind: z.literal("device_runtime_state"),
  deviceId: deviceIdSchema,
  snapshot: deviceRuntimeStateSchema,
}).strict().refine((event) => event.deviceId === event.snapshot.deviceId, "Runtime state must belong to its device.");
export type DeviceRuntimeStateEvent = z.infer<typeof deviceRuntimeStateEventSchema>;

/** What a field a device's build predates means: the setting it could not have turned on. */
const RUNTIME_STATE_DEFAULTS: Readonly<Record<string, unknown>> = { inferenceHostingEnabled: false };

/**
 * A replicated runtime state as this build understands it. Devices run
 * different builds: keep the fields this build knows, read a field an older
 * build never wrote as its default, and leave out a state that still does not
 * fit, rather than failing every device's state.
 */
export function readDeviceRuntimeStateEvent(value: unknown): DeviceRuntimeStateEvent | undefined {
  const exact = deviceRuntimeStateEventSchema.safeParse(value);
  if (exact.success) return exact.data;
  if (!value || typeof value !== "object") return undefined;
  const event = value as Record<string, unknown>;
  if (!event.snapshot || typeof event.snapshot !== "object") return undefined;
  const snapshot = { ...RUNTIME_STATE_DEFAULTS, ...Object.fromEntries(
    Object.entries(event.snapshot as Record<string, unknown>).filter(([key]) => DEVICE_RUNTIME_STATE_FIELDS.has(key))) };
  const known = deviceRuntimeStateEventSchema.safeParse({ ...event, snapshot });
  return known.success ? known.data : undefined;
}

export interface LegacyImportMarker {
  /** Host that held the authoritative row before migration. */
  hostDeviceId: DeviceId;
  hostEpoch: string;
  /** Former messages.message_ordinal; display only. */
  legacyOrdinal: DecimalInteger;
}

/* ------------------------------------------------------------------------ */
/* Anti-entropy payloads (new kinds inside assistant.conversation.v1 2.0).   */
/* ------------------------------------------------------------------------ */

export interface ReplicaHeadsPayload {
  kind: "replica_heads";
  requestId: string;
  accountWorkspaceId: string;
  /** At most 1000 per page. */
  streams: Array<{
    streamId: ReplicaStreamId;
    originDeviceId: DeviceId;
    headSeq: DecimalInteger;
    headDigest: EntryDigest;
  }>;
  pageToken: string | null;
}

export interface ReplicaEntriesRequestPayload {
  kind: "replica_entries_request";
  requestId: string;
  streamId: ReplicaStreamId;
  originDeviceId: DeviceId;
  fromSeq: DecimalInteger;
  /** <= 250 */
  maxEntries: number;
  /** Entry byte budget, <= 262144. A single valid entry may exceed it. */
  maxBytes: number;
}

export interface ReplicaEntriesPagePayload {
  kind: "replica_entries_page";
  requestId: string;
  /** Within the requested byte budget, except for a single entry up to 1 MiB. */
  entries: ReplicaLogEntry[];
  /** True when the responder has no entries after the last one returned. */
  complete: boolean;
}

/** Action-bound ACK: the receiver durably applied (or recognized) these entries. */
export interface ReplicaEntriesAppliedPayload {
  kind: "replica_entries_applied";
  requestId: string;
  streamId: ReplicaStreamId;
  originDeviceId: DeviceId;
  appliedThroughSeq: DecimalInteger;
  appliedThroughDigest: EntryDigest;
  outcome: "applied" | "pending_parents" | "rejected";
  rejection?: "bad_signature" | "unknown_origin" | "revoked_cut" | "chain_mismatch" | "equivocation" | "not_member" | "schema";
}

/** Online sequencing of a turn through its executor. */
export interface TurnProposePayload {
  kind: "turn_propose";
  turnId: SpineNodeId;
  conversationId: ConversationId;
  expectedHeads: SpineNodeId[];
  /** The complete TurnEvent with admission "sequenced" and authorSignature. */
  turn: TurnEvent;
}

export type TurnProposeResultPayload =
  | { kind: "turn_accepted"; turnId: SpineNodeId; entry: ReplicaEntryRef }
  | { kind: "turn_stale_heads"; turnId: SpineNodeId; currentHeads: SpineNodeId[] }
  | { kind: "turn_rejected"; turnId: SpineNodeId; code: "not_member" | "not_executor" | "invalid" };

/* ------------------------------------------------------------------------ */
/* UI projection. Fixtures conform to ReplicatedTranscript.  */
/* ------------------------------------------------------------------------ */

export interface ReplicatedTranscript {
  contract: "assistant.replicated-transcript/1";
  conversationId: ConversationId;
  accountWorkspaceId: string;
  /**
   * SHA-256 over the canonical sequence of node ids, reply revisions and
   * divergence structure. Excludes names and other presentation fields. Two
   * devices holding the same accepted entry set produce the same digest.
   */
  projectionDigest: string;
  /** "incomplete" while some accepted entries wait for missing parents. Their turns are shown in time order. */
  completeness: "complete" | "incomplete";
  pendingParentCount: number;
  metadata?: { title?: string; archived?: boolean; home_executor?: string; task?: ReplicatedTaskLink };
  items: TranscriptItem[];
  /** Messages a `message_removed` took out of `items`; absent when none was removed. */
  removedMessageIds?: string[];
}

export type TranscriptItem = TranscriptMessageItem | TranscriptDivergenceItem;

export interface TranscriptMessageItem {
  kind: "message";
  /** Stable React key: `msg:<messageId>`. */
  key: string;
  message: ReplicatedMessageView;
}

export interface TranscriptDivergenceItem {
  kind: "divergence";
  /** Stable React key: `div:<divergenceId>`. */
  key: string;
  divergence: DivergenceView;
}

export interface ReplicatedMessageView {
  messageId: MessageId;
  /** Turn node id; for a reply, the turn it answers. */
  nodeId: SpineNodeId;
  role: "user" | "assistant" | "system";
  authorDeviceId: DeviceId | null;
  authorDeviceName: string | null;
  executorDeviceId: DeviceId | null;
  executorDeviceName: string | null;
  runId: RunId | null;
  /** Null when there is no run: a system turn, or a queued turn that can never run. */
  runState: RunStateEvent["state"] | null;
  runErrorCode?: string | null;
  status: "queued" | "streaming" | "final" | "cancelled" | "error";
  text: string;
  parts: unknown[];
  finishReason: ReplyRevisionEvent["finishReason"];
  /** Where the reply ran, for example "Windows-Host · ollama · qwen". */
  route?: string | null;
  /** Real token speed and timing for this turn, when reported by Hermes. */
  metrics?: ReplyMetrics | null;
  createdAt: string;
  /**
   * 1-based position in canonical topological order across all branches, with
   * each reply following its turn. Changes when branches arrive. Never use it as
   * an identifier (result-image and speech requests move to messageId).
   */
  displayOrdinal: number;
  /** "offline" when the author wrote it without reaching the executor. */
  admission: TurnEvent["admission"] | null;
}

export interface DivergenceView {
  /** `<forkNodeId>`. Stable from "open" through "rejoined". */
  divergenceId: string;
  /** Last common spine node before the split. */
  forkNodeId: SpineNodeId;
  /** Last common message shown before the marker (the fork turn's reply if any). */
  afterMessageId: MessageId | null;
  /** First common spine node after the split; null while open. */
  rejoinNodeId: SpineNodeId | null;
  state: "open" | "rejoined";
  /**
   * True when branches were cross-linked by a partial merge and were grouped
   * by the fallback rule instead of nested decomposition.
   */
  crossLinked: boolean;
  notice: DivergenceNotice;
  /** Canonical order, identical on every device. Length >= 2. */
  branches: BranchView[];
}

export interface DivergenceNotice {
  kind: "history_diverged";
  branchCount: number;
  /** Union of author device names across branches, in branch order. */
  deviceNames: string[];
  firstDivergedAt: string;
  lastDivergedAt: string;
}

export interface BranchView {
  /** Node id of the branch's first spine node. */
  branchId: SpineNodeId;
  /** e.g. "iPhone" or "MacBook Pro + iPad"; derived from deviceNames. */
  label: string;
  deviceIds: DeviceId[];
  deviceNames: string[];
  range: {
    firstMessageId: MessageId;
    lastMessageId: MessageId;
    firstAt: string;
    lastAt: string;
    messageCount: number;
  };
  /** Recursive: a branch may contain nested divergences. */
  items: TranscriptItem[];
}

/**
 * Device-local presentation state. Never replicated and never part of
 * projectionDigest.
 */
export interface DivergenceSelectionState {
  /** divergenceId -> selected branchId. */
  selectedBranchByDivergence: Record<string, SpineNodeId>;
}
