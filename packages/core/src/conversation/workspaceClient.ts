export type { SequencedTurnBody, SequencedTurnOutbox, SequencedTurnProposal, SequencedTurnIntent } from "./replicated/replicatedTurn.js";
import { isReplicationPayload, type HistoryReplication } from "./replicated/historyReplication.js";
export { HistoryReplication, isReplicationPayload } from "./replicated/historyReplication.js";
export type { HistoryReplicationOptions, ReplicationPeer, ReplicationStore, ReplicaHead, ReplicaIngestResult } from "./replicated/historyReplication.js";
export { profileModelConfigId, selectHostFromProfilePriority } from "./profilePriorityHost.js";
export { NativeReplicationStore, nativeReplicatedTurns } from "./replicated/nativeReplicationStore.js";
export type { AvatarReplyLength, ProfileBackgroundPolicy, ProfileBackgroundPurpose, ProfileTemplate, ProfileTemplatePutEvent, ProfileTemplateRemovedEvent } from "./replicatedHistoryContract.js";
export { deviceRuntimeStateEventSchema, type DeviceRuntimeStateEvent } from "./replicatedHistoryContract.js";
export { PROFILE_TEMPLATE_STREAM_ID, PROVIDER_STREAM_ID, isReplicaStreamId, agentExecutorDeviceId, deviceMaySpawn } from "./replicatedHistoryContract.js";
export { BACKGROUND_IDLE_SECONDS, BACKGROUND_INTERVAL_MINUTES, PROFILE_BACKGROUND_PURPOSES, backgroundPolicyProblem } from "./replicatedHistoryContract.js";
export {
  chooseRoute, DEFAULT_DYNAMIC_FLOORS, defaultModelConfig, firstReachable, MIN_ROUTE_DWELL_MS, routeLabel, UPGRADE_HEADROOM_BYTES, withComputerDefaultEntries,
  type DynamicFloors, type ModelConfig, type ModelConfigEntry, type RouteCandidate, type RouteDecision, type RoutePolicyInput, type WhenShort,
} from "./modelConfigs.js";
export {
  BASELINE_DESKTOP_MODELS, SIMULATED_DESKTOP_HOSTS, expectedBaselineFor, installedBaselines,
  type BaselineHostClass, type BaselineModel, type BaselineScenario, type SimulatedHost,
} from "./baselineDesktopModels.js";
export {
  COMPACTION_CHURN_MIN_EVENTS, COMPACTION_CHURN_WINDOW_MS, STALL_SAMPLE_STREAK,
  bestOfRecentSpeeds, compactionIsChurning, turnSpeedIsStalled,
  type CompactionSample, type TurnSpeedSample,
} from "./recoverySignals.js";
export { sealCloudProviderSecret, openCloudProviderSecret, devicesMissingProviderEnvelope } from "./cloudProviders.js";
export type { CloudProviderSecret, SealedCloudProvider, CloudProviderRecipient } from "./cloudProviders.js";
export { recordTaskBrief, recordTaskReport, recordTaskStarted, taskReportTurn, taskStartedEvent, taskTitle, type TaskOutcome, type TaskSession } from "./replicated/taskProjection.js";
export type { RunAdmissionDecision, RunReservation } from "./replicated/nativeReplicationStore.js";
export type { NativeReplicaInvoke, NativeReplicaRequest, NativeReplicaStatus, NativeProjectionSummary } from "./replicated/nativeReplicationStore.js";
export { logConversation, readLogWorkspace, type LogConversation, type LogConversationSummary, type LogWorkspaceAgent } from "./replicated/logWorkspace.js";
export { DEFAULT_AGENT_ID, mainThreadId, taskThreadId, threadStreamId } from "./replicatedHistoryContract.js";
export type { ReplicatedTaskLink, ReplicatedTranscript, TranscriptItem as ReplicatedTranscriptItem, ReplicatedMessageView, ReplyMetrics, TurnEvent as ReplicatedTurnEvent, ApprovalStateEvent } from "./replicatedHistoryContract.js";
import type { HostMaintenanceRequest, HostMaintenanceResult } from "./hostMaintenance.js";
import { z } from "zod";
import type { PairingIdentity } from "./deviceIdentity.js";
import {
  conversationWorkspaceEnvelopeSchema,
  conversationWorkspacePayloadSchema,
  conversationWorkspaceValueDigest,
  conversationMessageOrdinalSchema,
  toolResultImageRequestSchema,
  messageSpeechRequestSchema, type MessageSpeechRequest, type MessageSpeechDelivery, type MessageSpeechVoiceStatus,
  markdownReportRequestSchema,
  type MarkdownReportRequest,
  type ToolResultImageRequest,
  signConversationWorkspaceEnvelope,
  verifyConversationWorkspaceEnvelope,
  type CanonicalConversationMessage,
  type ConversationApprovalSummary,
  type ConversationRunSummary,
  type ConversationSummary,
  type ConversationWorkspaceEnvelope,
  type ConversationWorkspacePayload,
} from "./workspaceProtocol.js";
import type {
  MemoryControlResult,
  ReadOnlyMemoryControlRequest,
} from "./memoryContract.js";
import type { LogConversation, LogConversationSummary } from "./replicated/logWorkspace.js";
import { appendTranscriptText } from "./replicated/liveTranscript.js";

type MutationPayload = Extract<ConversationWorkspacePayload, { commandId: string }>;
type MutationAck = Extract<ConversationWorkspacePayload, { kind: "mutation_ack" }>;
type WorkspaceError = Extract<ConversationWorkspacePayload, { kind: "workspace_error" }>;
type StreamDelta = Extract<ConversationWorkspacePayload, { kind: "stream_delta" }>;

export interface ConversationWorkspaceTransport {
  send(envelope: ConversationWorkspaceEnvelope): Promise<void>;
}

export interface ConversationWorkspaceOutboxRecord {
  commandId: string;
  conversationId: string;
  expectedAction: MutationAck["action"];
  subjectDigest: string;
  envelope: ConversationWorkspaceEnvelope;
  attempts: number;
  state: "pending" | "sending" | "failed";
  retryable?: boolean;
  lastError?: string;
}

export interface ConversationWorkspaceStreamProjection {
  /** When its first piece arrived. */
  startedAt: string;
  conversationId: string;
  runId: string;
  messageId: string;
  throughSequence: number;
  text: string;
  parts: NonNullable<StreamDelta["part"]>[];
}

export interface ConversationWorkspaceConversationProjection {
  /** A task thread's `task` names the turn and Hermes profile that started it. */
  conversation: LogConversationSummary;
  messages: CanonicalConversationMessage[];
  runs: ConversationRunSummary[];
  approvals: ConversationApprovalSummary[];
  streaming: ConversationWorkspaceStreamProjection[];
}

export interface ConversationWorkspaceClientSnapshot {
  activeConversationId?: string;
  conversations: LogConversationSummary[];
  projections: Record<string, ConversationWorkspaceConversationProjection>;
  drafts: Record<string, string>;
  outbox: ConversationWorkspaceOutboxRecord[];
  errors: WorkspaceError[];
}

export interface ConversationWorkspaceClientIntentSnapshot {
  activeConversationId?: string;
  drafts: Record<string, string>;
  outbox: ConversationWorkspaceOutboxRecord[];
}

export interface ConversationWorkspaceClientStoreChange {
  kind: "durable" | "stream" | "intent";
  conversationIds: string[];
}

export interface ConversationWorkspaceClientIntentCommit {
  reason: "outbox_enqueued" | "mutation_ack" | "mutation_rejected";
  commandId: string;
  intent: ConversationWorkspaceClientIntentSnapshot;
}

const workspaceMutationActionSchema = z.enum([
  "run.cancelled",
  "approval.applied",
]);

const workspaceOutboxRecordSchema = z.object({
  commandId: z.string().trim().min(1).max(128),
  conversationId: z.string().trim().min(1).max(128),
  expectedAction: workspaceMutationActionSchema,
  subjectDigest: z.string().regex(/^[a-f0-9]{64}$/),
  envelope: conversationWorkspaceEnvelopeSchema,
  attempts: z.number().int().nonnegative(),
  state: z.enum(["pending", "sending", "failed"]),
  retryable: z.boolean().optional(),
  lastError: z.string().max(16 * 1024).optional(),
}).strict();

const OPEN_RUN_STATES: ReadonlySet<ConversationRunSummary["state"]> = new Set(["queued", "running", "cancelling"]);
/** A reply the log does not show as running stops counting this long after its last delta. */
const STREAM_SILENCE_MS = 30_000;

/**
 * Whether a conversation is doing work: a run that has not finished, or a reply
 * still arriving live from its executor. The status of a message or of one of
 * its parts never counts; a stale `streaming` part on a settled reply is not work.
 */
export function conversationBusy(projection: { runs: readonly ConversationRunSummary[]; streaming: readonly unknown[] }): boolean {
  return projection.runs.some(run => OPEN_RUN_STATES.has(run.state)) || projection.streaming.length > 0;
}

/**
 * What one device shows: threads derived from its log, the approvals their
 * executors' registers hold, replies still streaming, and this device's own
 * drafts, selection and unconfirmed commands. Only the last three persist.
 */
export class InMemoryConversationWorkspaceClientStore {
  private log = new Map<string, LogConversation>();
  private registerApprovals: ConversationApprovalSummary[] = [];
  private readonly streams = new Map<string, ConversationWorkspaceStreamProjection>();
  private readonly streamExpiry = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly drafts = new Map<string, string>();
  private readonly outbox = new Map<string, ConversationWorkspaceOutboxRecord>();
  private readonly errors: WorkspaceError[] = [];
  private readonly listeners = new Set<(change: ConversationWorkspaceClientStoreChange) => void>();
  private activeConversationId?: string;
  private cachedViewSnapshot?: ConversationWorkspaceClientSnapshot;

  constructor(intent?: ConversationWorkspaceClientIntentSnapshot) {
    if (intent) this.hydrate(intent);
  }

  subscribe(listener: (change: ConversationWorkspaceClientStoreChange) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Replace the threads with the latest read of the log. */
  setConversations(conversations: readonly LogConversation[]): void {
    const next = new Map(conversations.map(item => [item.conversation.conversationId, item]));
    if (stableJson([...next]) === stableJson([...this.log])) return;
    this.log = next;
    // A stream gives way to its logged reply, and goes away when its run is over.
    for (const [messageId, stream] of this.streams) if (this.streamEnded(stream)) this.dropStream(messageId);
    this.notify({ kind: "durable", conversationIds: [...next.keys()] });
  }

  /**
   * Whether no more of this reply will arrive: it is logged, or its run is over.
   * A run the log does not show yet is told from one it never will by whether
   * the thread has any run open; deltas can arrive before the turn replicates.
   */
  private streamEnded(stream: ConversationWorkspaceStreamProjection): boolean {
    const thread = this.log.get(stream.conversationId);
    if (!thread) return false;
    if (thread.messages.some(message => message.messageId === stream.messageId)) return true;
    const run = thread.runs.find(item => item.runId === stream.runId);
    return run ? !OPEN_RUN_STATES.has(run.state) : !thread.runs.some(item => OPEN_RUN_STATES.has(item.state));
  }

  private dropStream(messageId: string): void {
    this.streams.delete(messageId);
    clearTimeout(this.streamExpiry.get(messageId));
    this.streamExpiry.delete(messageId);
  }

  /** The executor finished or abandoned a run: none of its replies is still arriving. */
  endRunStreams(runId: string): void {
    const ended = [...this.streams].filter(([, stream]) => stream.runId === runId);
    if (!ended.length) return;
    for (const [messageId] of ended) this.dropStream(messageId);
    this.notify({ kind: "stream", conversationIds: [...new Set(ended.map(([, stream]) => stream.conversationId))] });
  }

  /**
   * A stream is evidence of work only while deltas keep arriving or the log shows
   * its run open. Whatever ended it without the log saying so stops counting here.
   */
  private expireWhenSilent(messageId: string): void {
    clearTimeout(this.streamExpiry.get(messageId));
    const timer = setTimeout(() => {
      this.streamExpiry.delete(messageId);
      const stream = this.streams.get(messageId);
      const run = stream && this.log.get(stream.conversationId)?.runs.find(item => item.runId === stream.runId);
      if (!stream || (run && OPEN_RUN_STATES.has(run.state))) return;
      this.streams.delete(messageId);
      this.notify({ kind: "stream", conversationIds: [stream.conversationId] });
    }, STREAM_SILENCE_MS);
    (timer as { unref?: () => void }).unref?.();
    this.streamExpiry.set(messageId, timer);
  }

  snapshot(): ConversationWorkspaceClientSnapshot {
    const rows = [...this.log.values()]
      .sort((left, right) => compareConversationSummary(left.conversation, right.conversation));
    return {
      activeConversationId: this.activeConversationId,
      conversations: rows.map(row => structuredClone(row.conversation)),
      projections: Object.fromEntries(rows.map(row => {
        const conversationId = row.conversation.conversationId;
        const streaming = [...this.streams.values()].filter(item => item.conversationId === conversationId);
        // A reply still being written is not in the log yet; it holds its place here.
        const writing = streaming.filter(stream => !row.messages.some(message => message.messageId === stream.messageId));
        return [conversationId, {
          ...structuredClone(row),
          messages: [...structuredClone(row.messages), ...writing.map((stream, index): CanonicalConversationMessage => ({
            messageId: stream.messageId, conversationId, messageOrdinal: conversationMessageOrdinalSchema.parse(String(row.messages.length + index + 1)),
            role: "assistant", authorDeviceId: null, commandId: null, runId: stream.runId, status: "streaming",
            text: "", finishReason: null, createdAt: stream.startedAt, finalizedAt: null, parts: [],
          }))],
          approvals: structuredClone(this.registerApprovals.filter(item => item.conversationId === conversationId)),
          streaming: structuredClone(streaming),
        }];
      })),
      drafts: Object.fromEntries(this.drafts),
      outbox: [...this.outbox.values()].map((record) => structuredClone(record)),
      errors: this.errors.map((error) => structuredClone(error)),
    };
  }

  viewSnapshot(): ConversationWorkspaceClientSnapshot {
    this.cachedViewSnapshot ??= this.snapshot();
    return this.cachedViewSnapshot;
  }

  intentSnapshot(): ConversationWorkspaceClientIntentSnapshot {
    return {
      activeConversationId: this.activeConversationId,
      drafts: Object.fromEntries(this.drafts),
      outbox: [...this.outbox.values()].map((record) => structuredClone(record)),
    };
  }

  /** Restore what this device saved: selection, drafts and unconfirmed commands. */
  hydrate(intent: ConversationWorkspaceClientIntentSnapshot): void {
    const records = intent.outbox.map(record => this.validateHydratedOutbox(record));
    this.outbox.clear();
    for (const record of records) this.outbox.set(record.commandId, record);
    this.drafts.clear();
    for (const [conversationId, draft] of Object.entries(intent.drafts)) {
      if (draft) this.drafts.set(conversationId, draft);
    }
    this.activeConversationId = intent.activeConversationId;
    this.notify();
  }

  selectedConversationId(): string | undefined {
    return this.activeConversationId;
  }

  hasConversation(conversationId: string): boolean {
    return this.log.has(conversationId);
  }

  conversationSummary(conversationId: string): ConversationSummary | undefined {
    const conversation = this.log.get(conversationId)?.conversation;
    return conversation ? structuredClone(conversation) : undefined;
  }

  approvalSummary(permissionRequestId: string): ConversationApprovalSummary | undefined {
    const approval = this.registerApprovals.find(item => item.permissionRequestId === permissionRequestId);
    return approval ? structuredClone(approval) : undefined;
  }

  /** Replace the approvals the executors' registers currently hold. */
  setApprovals(approvals: readonly ConversationApprovalSummary[]): void {
    if (stableJson(approvals) === stableJson(this.registerApprovals)) return;
    this.registerApprovals = approvals.map(approval => structuredClone(approval));
    this.notify();
  }

  selectConversation(conversationId: string): void {
    if (!this.log.has(conversationId)) {
      throw new Error("Conversation is not available on this device.");
    }
    if (this.activeConversationId === conversationId) return;
    this.activeConversationId = conversationId;
    this.notify();
  }

  clearActiveConversation(conversationId?: string): void {
    if (conversationId && this.activeConversationId !== conversationId) return;
    if (!this.activeConversationId) return;
    this.activeConversationId = undefined;
    this.notify();
  }

  setDraft(conversationId: string, draft: string): void {
    if (!this.log.has(conversationId)) {
      throw new Error("Conversation is not available on this device.");
    }
    if (draft) this.drafts.set(conversationId, draft);
    else this.drafts.delete(conversationId);
    this.notify();
  }

  getDraft(conversationId: string): string {
    return this.drafts.get(conversationId) ?? "";
  }

  outboxRecord(commandId: string): ConversationWorkspaceOutboxRecord | undefined {
    const record = this.outbox.get(commandId);
    return record ? structuredClone(record) : undefined;
  }

  hasOutboxRecord(commandId: string): boolean {
    return this.outbox.has(commandId);
  }

  enqueue(record: ConversationWorkspaceOutboxRecord): void {
    if (this.outbox.has(record.commandId)) {
      const existing = this.outbox.get(record.commandId)!;
      if (existing.subjectDigest !== record.subjectDigest) {
        throw new Error("Conversation command id was reused with different content.");
      }
      return;
    }
    this.outbox.set(record.commandId, structuredClone(record));
    this.notify();
  }

  markOutboxSending(commandId: string): void {
    const record = this.requireOutbox(commandId);
    record.state = "sending";
    record.attempts += 1;
    record.lastError = undefined;
    this.notify();
  }

  markOutboxPending(commandId: string): void {
    const record = this.outbox.get(commandId);
    if (!record) return;
    record.state = "pending";
    record.lastError = undefined;
    this.notify();
  }

  markOutboxFailed(commandId: string, error: unknown): void {
    const record = this.outbox.get(commandId);
    if (!record) return;
    record.state = "failed";
    // Persist only a closed status marker. Transport and native exception
    // strings can contain local paths, provider values, or prompt fragments.
    void error;
    record.retryable = true;
    record.lastError = "delivery_failed";
    this.notify();
  }

  markOutboxRejected(commandId: string, code: WorkspaceError["code"]): void {
    const record = this.outbox.get(commandId);
    if (!record) return;
    record.state = "failed";
    record.retryable = false;
    // Error codes are a closed protocol enum and cannot contain host, prompt,
    // or local runtime details.
    record.lastError = code;
    this.notify();
  }

  acknowledge(ack: MutationAck): boolean {
    const record = this.outbox.get(ack.commandId);
    if (!record) return false;
    if (
      ack.conversationId !== record.conversationId
      || ack.action !== record.expectedAction
      || ack.subjectDigest !== record.subjectDigest
    ) {
      return false;
    }
    this.outbox.delete(ack.commandId);
    this.notify();
    return true;
  }

  pendingOutbox(): ConversationWorkspaceOutboxRecord[] {
    return [...this.outbox.values()]
      .filter((record) =>
        record.state === "pending"
        || (record.state === "failed" && record.retryable !== false)
      )
      .map((record) => structuredClone(record));
  }

  applyStreamDelta(delta: StreamDelta): void {
    // A delta may arrive before anything else about its reply has.
    const message = this.log.get(delta.conversationId)?.messages.find(item => item.messageId === delta.messageId);
    if (
      message && (message.conversationId !== delta.conversationId
      || message.runId !== delta.runId
      || message.status === "final")
    ) {
      return;
    }
    // A late delta of a run that is over is not a reply being written.
    const run = this.log.get(delta.conversationId)?.runs.find(item => item.runId === delta.runId);
    if (run && !OPEN_RUN_STATES.has(run.state)) return;
    const existing = this.streams.get(delta.messageId);
    if (existing && delta.streamSequence <= existing.throughSequence) return;
    const next: ConversationWorkspaceStreamProjection = existing
      ? structuredClone(existing)
      : {
          startedAt: delta.emittedAt,
          conversationId: delta.conversationId,
          runId: delta.runId,
          messageId: delta.messageId,
          throughSequence: -1,
          text: "",
          parts: [],
        };
    next.throughSequence = delta.streamSequence;
    if (delta.deltaKind === "text" && delta.text) {
      next.text = (next.text + delta.text).slice(0, 256 * 1024);
      if (!delta.part) appendTranscriptText(next.parts, delta.messageId, delta.streamSequence, delta.text);
    }
    if (delta.part) {
      const part = delta.part;
      const existingIndex = next.parts.findIndex((candidate) =>
        candidate.partId === part.partId
        || (candidate.kind === "tool" && part.kind === "tool"
          && candidate.toolCallId === part.toolCallId)
        || (candidate.kind === "source" && part.kind === "source"
          && candidate.sourceId === part.sourceId));
      if (existingIndex >= 0) {
        const previous = next.parts[existingIndex]!;
        next.parts[existingIndex] = previous.kind === "reasoning" && part.kind === "reasoning"
          ? { ...part, ordinal: previous.ordinal, text: (previous.text + part.text).slice(0, 16 * 1024) }
          : { ...part, ordinal: previous.ordinal };
      } else if (next.parts.length < 512) {
        next.parts.push({ ...structuredClone(part), ordinal: next.parts.length });
      }
    }
    this.streams.set(delta.messageId, next);
    this.expireWhenSilent(delta.messageId);
    if (this.streams.size > 32) this.dropStream(this.streams.keys().next().value!);
    this.notify({ kind: "stream", conversationIds: [delta.conversationId] });
  }

  addError(error: WorkspaceError): void {
    this.errors.push(structuredClone(error));
    if (this.errors.length > 20) this.errors.splice(0, this.errors.length - 20);
    this.notify();
  }

  private requireOutbox(commandId: string): ConversationWorkspaceOutboxRecord {
    const record = this.outbox.get(commandId);
    if (!record) throw new Error("Conversation outbox command does not exist.");
    return record;
  }

  private validateHydratedOutbox(
    input: z.infer<typeof workspaceOutboxRecordSchema>,
  ): ConversationWorkspaceOutboxRecord {
    const record = workspaceOutboxRecordSchema.parse(input);
    const payload = record.envelope.payload;
    if (
      !("commandId" in payload)
      || typeof payload.commandId !== "string"
      || !("conversationId" in payload)
      || typeof payload.conversationId !== "string"
      || payload.commandId !== record.commandId
      || payload.conversationId !== record.conversationId
      || record.envelope.payloadDigest !== record.subjectDigest
      || expectedMutationAction(payload) !== record.expectedAction
    ) {
      throw new Error("Conversation workspace outbox record does not match its signed command.");
    }
    return {
      ...structuredClone(record),
      // A process can stop after the snapshot records "sending" but before
      // delivery or ACK. Restarting it as pending preserves at-least-once
      // delivery without introducing another retry owner.
      state: record.state === "sending" ? "pending" : record.state,
    };
  }

  private notify(
    change: ConversationWorkspaceClientStoreChange = { kind: "intent", conversationIds: [] },
  ): void {
    this.cachedViewSnapshot = undefined;
    for (const listener of this.listeners) listener(change);
  }
}

export interface ConversationWorkspaceControllerOptions {
  identity: PairingIdentity;
  hostDeviceId: string;
  hostSigningPublicKey: JsonWebKey;
  pairingEpoch: string;
  hostEpoch: string;
  transport: ConversationWorkspaceTransport;
  store?: InMemoryConversationWorkspaceClientStore;
  replication?: HistoryReplication;
  persistClientIntent?: (
    commit: ConversationWorkspaceClientIntentCommit,
  ) => void | Promise<void>;
  /** Live caller speech for the paired device's active call. */
  onVoiceCallPartial?: (callId: string, text: string) => void;
  now?: () => Date;
  createId?: () => string;
}

type RequestRecord =
  | { kind: "call"; callId: string; resolve(state: import("./voiceCall.js").VoiceCallState): void; reject(error: Error): void; timeout: ReturnType<typeof setTimeout> }
  | { kind: "maintenance"; request: HostMaintenanceRequest; resolve(result: HostMaintenanceResult): void; reject(error: Error): void; timeout: ReturnType<typeof setTimeout> }
  | { kind: "speechWarm"; conversationId: string; model: MessageSpeechRequest["model"]; resolve(): void; reject(error: Error): void; timeout: ReturnType<typeof setTimeout> }
  | { kind: "speechVoice"; conversationId: string; model: MessageSpeechRequest["model"]; resolve(status: MessageSpeechVoiceStatus): void; reject(error: Error): void; timeout: ReturnType<typeof setTimeout> }
  | { kind: "speech"; request: MessageSpeechRequest; resolve(audio: MessageSpeechDelivery): void; reject(error: Error): void; timeout: ReturnType<typeof setTimeout> }
  | {
      kind: "memory";
      conversationId: string;
      request: ReadOnlyMemoryControlRequest;
      resolve(result: MemoryControlResult): void;
      reject(error: Error): void;
      timeout: ReturnType<typeof setTimeout>;
    }
  | {
      kind: "recentHistory";
      conversationId: string;
      resolve(messages: Extract<ConversationWorkspacePayload, { kind: "recent_history" }>["messages"]): void;
      reject(error: Error): void;
      timeout: ReturnType<typeof setTimeout>;
    }
  | {
      kind: "image";
      request: ToolResultImageRequest;
      resolve(): void;
      reject(error: Error): void;
      timeout: ReturnType<typeof setTimeout>;
    }
  | {
      kind: "report";
      request: MarkdownReportRequest;
      resolve(): void;
      reject(error: Error): void;
      timeout: ReturnType<typeof setTimeout>;
    };

/**
 * A paired device's requests to its computer. History is not one of them: it
 * replicates, and the store is filled from the log.
 */
export class ConversationWorkspaceController {
  readonly store: InMemoryConversationWorkspaceClientStore;
  private readonly identity: PairingIdentity;
  private readonly hostDeviceId: string;
  private readonly hostSigningPublicKey: JsonWebKey;
  private readonly pairingEpoch: string;
  private readonly hostEpoch: string;
  private readonly transport: ConversationWorkspaceTransport;
  private readonly replication?: HistoryReplication;
  private readonly persistClientIntent?: ConversationWorkspaceControllerOptions["persistClientIntent"];
  private readonly onVoiceCallPartial?: ConversationWorkspaceControllerOptions["onVoiceCallPartial"];
  private readonly now: () => Date;
  private readonly createId: () => string;
  private readonly requests = new Map<string, RequestRecord>();
  private readonly recentResultRequestIds = new Set<string>();
  private readonly receivedEnvelopes = new Map<string, string>();
  private readonly outboxSends = new Set<string>();
  private readonly outboxLastAttemptAt = new Map<string, number>();
  private subscribedConversationId?: string;

  constructor(options: ConversationWorkspaceControllerOptions) {
    if (options.identity.deviceId === options.hostDeviceId) {
      throw new Error("Conversation workspace client and host identities must differ.");
    }
    this.identity = options.identity;
    this.hostDeviceId = options.hostDeviceId;
    this.hostSigningPublicKey = options.hostSigningPublicKey;
    this.pairingEpoch = options.pairingEpoch;
    this.hostEpoch = options.hostEpoch;
    this.transport = options.transport;
    this.replication = options.replication;
    this.persistClientIntent = options.persistClientIntent;
    this.onVoiceCallPartial = options.onVoiceCallPartial;
    this.store = options.store ?? new InMemoryConversationWorkspaceClientStore();
    this.now = options.now ?? (() => new Date());
    this.createId = options.createId ?? (() => globalThis.crypto.randomUUID());
  }

  getSnapshot(): ConversationWorkspaceClientSnapshot {
    return this.store.snapshot();
  }

  getViewSnapshot(): ConversationWorkspaceClientSnapshot {
    return this.store.viewSnapshot();
  }

  subscribe(listener: (change: ConversationWorkspaceClientStoreChange) => void): () => void {
    return this.store.subscribe(listener);
  }

  setDraft(conversationId: string, draft: string): void {
    this.store.setDraft(conversationId, draft);
  }

  async selectConversation(conversationId: string): Promise<void> {
    const previous = this.subscribedConversationId;
    if (this.store.selectedConversationId() !== conversationId) {
      this.store.selectConversation(conversationId);
    }
    if (previous === conversationId) return;
    if (previous) {
      await this.sendOneWay({
        kind: "unsubscribe_conversation",
        requestId: this.createId(),
        conversationId: previous,
      }).catch(() => undefined);
    }
    this.subscribedConversationId = undefined;
    await this.renewActiveConversationSubscription().catch(() => undefined);
  }

  /** Reannounce the live-reply subscription after OpenRTC replaces a route. */
  async renewActiveConversationSubscription(): Promise<void> {
    const conversationId = this.store.selectedConversationId();
    if (!conversationId) {
      this.subscribedConversationId = undefined;
      return;
    }
    await this.sendOneWay({
      kind: "subscribe_conversation",
      requestId: this.createId(),
      conversationId,
    });
    this.subscribedConversationId = conversationId;
  }

  prepareMessageSpeech(conversationId: string, model: MessageSpeechRequest["model"]): Promise<void> {
    this.requireSynchronizedConversation(conversationId);
    if ([...this.requests.values()].some(value => value.kind === "speechWarm")) return Promise.reject(new Error("Voice preparation is already pending."));
    const requestId = this.createId();
    this.recentResultRequestIds.add(requestId);
    if (this.recentResultRequestIds.size > 128) this.recentResultRequestIds.delete(this.recentResultRequestIds.values().next().value!);
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => { this.requests.delete(requestId); reject(new Error("Voice preparation timed out.")); }, 180_000);
      const record: RequestRecord = { kind: "speechWarm", conversationId, model, resolve, reject, timeout };
      this.requests.set(requestId, record);
      void this.sendRequest({ kind: "prepare_message_speech", requestId, conversationId, model }, record).catch(error => {
        clearTimeout(timeout); this.requests.delete(requestId); reject(error instanceof Error ? error : new Error(String(error)));
      });
    });
  }

  /** Reads the host voice installation, optionally asking the host to download its built-in voice. */
  ensureMessageSpeechVoice(conversationId: string, model: MessageSpeechRequest["model"], install: boolean): Promise<MessageSpeechVoiceStatus> {
    this.requireSynchronizedConversation(conversationId);
    if ([...this.requests.values()].filter(value => value.kind === "speechVoice").length >= 2) return Promise.reject(new Error("Host voice status is already pending."));
    const requestId = this.createId();
    this.recentResultRequestIds.add(requestId);
    if (this.recentResultRequestIds.size > 128) this.recentResultRequestIds.delete(this.recentResultRequestIds.values().next().value!);
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => { this.requests.delete(requestId); reject(new Error("The host did not report its voice status.")); }, 30_000);
      const record: RequestRecord = { kind: "speechVoice", conversationId, model, resolve, reject, timeout };
      this.requests.set(requestId, record);
      void this.sendRequest({ kind: "ensure_message_speech_voice", requestId, conversationId, model, install }, record).catch(error => {
        clearTimeout(timeout); this.requests.delete(requestId); reject(error instanceof Error ? error : new Error(String(error)));
      });
    });
  }

  controlVoiceCall(request: import("./voiceCall.js").VoiceCallRequest): Promise<import("./voiceCall.js").VoiceCallState> {
    this.requireSynchronizedConversation(request.conversationId);
    // Audio has its own bounded FIFO. Leave room for concurrent system mute,
    // playback hold and hang-up controls without blocking them behind a frame.
    if ([...this.requests.values()].filter(value => value.kind === "call").length >= 8) return Promise.reject(new Error("Call audio could not keep up. End the call and reconnect."));
    const requestId = this.createId();
    this.recentResultRequestIds.add(requestId);
    if (this.recentResultRequestIds.size > 128) this.recentResultRequestIds.delete(this.recentResultRequestIds.values().next().value!);
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => { this.requests.delete(requestId); reject(new Error("The host did not confirm the call. No audio was retried.")); }, request.action === "start" ? 180_000 : 10_000);
      const record: RequestRecord = { kind: "call", callId: request.callId, resolve, reject, timeout };
      this.requests.set(requestId, record);
      void this.sendRequest({ kind: "voice_call", requestId, request }, record).catch(error => {
        clearTimeout(timeout); this.requests.delete(requestId); reject(error instanceof Error ? error : new Error(String(error)));
      });
    });
  }

  requestMessageSpeech(input: MessageSpeechRequest): Promise<MessageSpeechDelivery> {
    const request = messageSpeechRequestSchema.parse(input);
    this.requireSynchronizedConversation(request.conversationId);
    if (this.requests.has(request.requestId) || this.recentResultRequestIds.has(request.requestId)
      || [...this.requests.values()].filter(value => value.kind === "speech").length >= 2) throw new Error("Speech is already being prepared.");
    this.recentResultRequestIds.add(request.requestId);
    if (this.recentResultRequestIds.size > 128) this.recentResultRequestIds.delete(this.recentResultRequestIds.values().next().value!);
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        void this.cancelMessageSpeech(request).catch(() => undefined);
      }, 180_000);
      const record: RequestRecord = { kind: "speech", request, resolve, reject, timeout };
      this.requests.set(request.requestId, record);
      void this.sendRequest({ ...request, kind: "request_message_speech" }, record).catch(error => {
        clearTimeout(timeout); this.requests.delete(request.requestId);
        reject(error instanceof Error ? error : new Error(String(error)));
      });
    });
  }

  async cancelMessageSpeech(request: Pick<MessageSpeechRequest, "requestId" | "conversationId">): Promise<void> {
    const pending = this.requests.get(request.requestId);
    if (pending?.kind === "speech") {
      clearTimeout(pending.timeout); this.requests.delete(request.requestId);
      pending.reject(new DOMException("Speech request cancelled.", "AbortError"));
    }
    await this.sendOneWay({ requestId: request.requestId, conversationId: request.conversationId, kind: "cancel_message_speech" });
  }

  requestToolResultImage(input: ToolResultImageRequest, timeoutMs = 30_000): Promise<void> {
    return this.requestResult({ kind: "image", request: toolResultImageRequestSchema.parse(input) }, timeoutMs);
  }

  requestMarkdownReport(input: MarkdownReportRequest, timeoutMs = 30_000): Promise<void> {
    return this.requestResult({ kind: "report", request: markdownReportRequestSchema.parse(input) }, timeoutMs);
  }

  private requestResult(input: { kind: "image"; request: ToolResultImageRequest }
    | { kind: "report"; request: MarkdownReportRequest }, timeoutMs: number): Promise<void> {
    const { request } = input;
    this.requireSynchronizedConversation(request.conversationId);
    if ([...this.requests.values()].filter((value) => value.kind === "image" || value.kind === "report").length >= 4
      || this.requests.has(request.requestId) || this.recentResultRequestIds.has(request.requestId)) {
      throw new Error("Too many pending or reused result requests.");
    }
    this.recentResultRequestIds.add(request.requestId);
    if (this.recentResultRequestIds.size > 128) this.recentResultRequestIds.delete(this.recentResultRequestIds.values().next().value!);
    return new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.requests.delete(request.requestId);
        reject(new Error("Saved result request timed out."));
      }, Math.max(1_000, Math.min(timeoutMs, 30_000)));
      const record: RequestRecord = { ...input, resolve, reject, timeout };
      // Reserve before asynchronous signing, so shutdown also cancels this phase.
      this.requests.set(request.requestId, record);
      const payload = input.kind === "image" ? { ...input.request, kind: "request_tool_result_image" as const }
        : { ...input.request, kind: "request_markdown_report" as const };
      void this.sendRequest(payload, record).catch((error) => {
        clearTimeout(timeout);
        this.requests.delete(request.requestId);
        reject(error instanceof Error ? error : new Error(String(error)));
      });
    });
  }

  cancelPendingResultRequests(): void {
    for (const [id, request] of this.requests) if (request.kind === "call" || request.kind === "maintenance" || request.kind === "image" || request.kind === "report" || request.kind === "speech" || request.kind === "speechWarm" || request.kind === "speechVoice") {
      clearTimeout(request.timeout);
      this.requests.delete(id);
      request.reject(new Error("Saved result request cancelled."));
    }
  }

  async requestHostMaintenance(request: HostMaintenanceRequest): Promise<HostMaintenanceResult> {
    if ([...this.requests.values()].some(value => value.kind === "maintenance")) {
      throw new Error("A host update request is already pending.");
    }
    const requestId = this.createId();
    this.recentResultRequestIds.add(requestId);
    if (this.recentResultRequestIds.size > 128) this.recentResultRequestIds.delete(this.recentResultRequestIds.values().next().value!);
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.requests.delete(requestId);
        reject(new Error("Host update request timed out. Reconnect and refresh status before trying again."));
      }, request.action === "prepare_update" ? 300_000 : 30_000);
      const record: RequestRecord = { kind: "maintenance", request, resolve, reject, timeout };
      this.requests.set(requestId, record);
      void this.sendRequest({ kind: "request_host_maintenance", requestId, request }, record).catch(error => {
        clearTimeout(timeout);
        this.requests.delete(requestId);
        reject(error instanceof Error ? error : new Error(String(error)));
      });
    });
  }

  async requestMemory(
    conversationId: string,
    request: ReadOnlyMemoryControlRequest,
    timeoutMs = 10_000,
  ): Promise<MemoryControlResult> {
    const conversation = this.requireSynchronizedConversation(conversationId);
    if (conversation.conversationMode !== "assistant") {
      throw new Error("Long-term memory belongs to the Assistant timeline.");
    }
    const requestId = this.createId();
    return new Promise<MemoryControlResult>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.requests.delete(requestId);
        reject(new Error("Assistant memory request timed out."));
      }, Math.max(1_000, Math.min(timeoutMs, 30_000)));
      void this.sendRequest({
        kind: "request_memory",
        requestId,
        conversationId,
        request,
      }, {
        kind: "memory",
        conversationId,
        request,
        resolve,
        reject,
        timeout,
      }).catch((error) => {
        clearTimeout(timeout);
        this.requests.delete(requestId);
        reject(error instanceof Error ? error : new Error(String(error)));
      });
    });
  }

  /** Newest N turns from the host for browser warm history (not full replica sync). */
  async requestRecentHistory(
    conversationId: string,
    maxItems: number,
    timeoutMs = 15_000,
  ): Promise<Extract<ConversationWorkspacePayload, { kind: "recent_history" }>["messages"]> {
    const requestId = this.createId();
    const limit = Math.max(1, Math.min(80, Math.floor(maxItems)));
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.requests.delete(requestId);
        reject(new Error("Recent history request timed out."));
      }, Math.max(1_000, Math.min(timeoutMs, 30_000)));
      const record: RequestRecord = {
        kind: "recentHistory",
        conversationId,
        resolve,
        reject,
        timeout,
      };
      this.requests.set(requestId, record);
      void this.sendRequest({
        kind: "request_recent_history",
        requestId,
        conversationId,
        maxItems: limit,
      }, record).catch((error) => {
        clearTimeout(timeout);
        this.requests.delete(requestId);
        reject(error instanceof Error ? error : new Error(String(error)));
      });
    });
  }

  async sendReplicatedTurn(input: Parameters<HistoryReplication["submitTurn"]>[0]) {
    if (!this.replication) throw new Error("Replicated turn delivery is unavailable.");
    return this.replication.submitTurn(input);
  }

  async decideApproval(
    permissionRequestId: string,
    decision: Extract<
      ConversationWorkspacePayload,
      { kind: "decide_approval" }
    >["decision"],
  ): Promise<{
    conversationId: string;
    commandId: string;
    queued: boolean;
  }> {
    const approval = this.store.approvalSummary(permissionRequestId);
    if (!approval || approval.status !== "pending") {
      throw new Error("Approval request is no longer pending.");
    }
    const commandId = this.createId();
    const payload = conversationWorkspacePayloadSchema.parse({
      kind: "decide_approval",
      commandId,
      conversationId: approval.conversationId,
      runId: approval.runId,
      permissionRequestId: approval.permissionRequestId,
      approvalSubjectDigest: approval.approvalSubjectDigest,
      decision,
    }) as MutationPayload;
    const envelope = this.replication
      ? await signConversationWorkspaceEnvelope(this.identity, {
        targetDeviceId: this.hostDeviceId, pairingEpoch: this.pairingEpoch, hostEpoch: this.hostEpoch,
        payload, issuedAt: this.now(), envelopeId: this.createId(), replicatedApproval: true,
      })
      : await this.sign(payload);
    if (this.replication) {
      // Replicated approvals must be decided against the live executor. A
      // failed send leaves the decision pending on the executor.
      await this.replication.sendApproval(envelope);
      return { conversationId: approval.conversationId, commandId, queued: false };
    }
    this.store.enqueue(outboxRecord(envelope, "approval.applied"));
    await this.persistIntentCommit("outbox_enqueued", commandId);
    const queued = !(await this.trySendOutbox(commandId));
    return {
      conversationId: approval.conversationId,
      commandId,
      queued,
    };
  }

  async flushOutbox(options: { minimumRetryDelayMs?: number } = {}): Promise<number> {
    let sent = 0;
    const retryDelay = Math.max(0, options.minimumRetryDelayMs ?? 0);
    for (const record of this.store.pendingOutbox()) {
      if (this.replication && record.envelope.payload.kind === "decide_approval") continue;
      if (this.outboxSends.has(record.commandId)) continue;
      const lastAttemptAt = this.outboxLastAttemptAt.get(record.commandId);
      if (lastAttemptAt !== undefined && Date.now() - lastAttemptAt < retryDelay) continue;
      if (await this.trySendOutbox(record.commandId)) sent += 1;
    }
    return sent;
  }

  private requireSynchronizedConversation(conversationId: string): ConversationSummary {
    const conversation = this.store.conversationSummary(conversationId);
    if (!conversation) {
      throw new Error("Conversation has not reached this device yet.");
    }
    return conversation;
  }

  async receive(
    input: ConversationWorkspaceEnvelope,
    admittedSenderDeviceId: string,
  ): Promise<void> {
    if (isReplicationPayload(input.payload)) {
      if (input.senderDeviceId !== admittedSenderDeviceId) throw new Error("Replication sender mismatch.");
      await this.replication?.receive(input);
      return;
    }
    const envelope = await verifyConversationWorkspaceEnvelope(
      input,
      this.hostSigningPublicKey,
      {
        expectedSenderDeviceId: admittedSenderDeviceId,
        expectedTargetDeviceId: this.identity.deviceId,
        expectedPairingEpoch: this.pairingEpoch,
        expectedHostEpoch: this.hostEpoch,
        now: this.now(),
      },
    );
    if (admittedSenderDeviceId !== this.hostDeviceId) {
      throw new Error("Conversation workspace envelope was not sent by the paired host.");
    }
    const encoded = stableJson(envelope);
    const prior = this.receivedEnvelopes.get(envelope.envelopeId);
    if (prior) {
      if (prior !== encoded) throw new Error("Workspace envelope id was reused with different content.");
      return;
    }
    const rememberEnvelope = () => {
      this.receivedEnvelopes.set(envelope.envelopeId, encoded);
    };

    const payload = envelope.payload;
    if (payload.kind === "mutation_ack") {
      if (this.store.acknowledge(payload)) this.outboxLastAttemptAt.delete(payload.commandId);
      await this.persistIntentCommit("mutation_ack", payload.commandId);
      rememberEnvelope();
      return;
    }
    if (payload.kind === "voice_call_partial") {
      this.onVoiceCallPartial?.(payload.callId, payload.text);
      rememberEnvelope();
      return;
    }
    if (payload.kind === "voice_call_state") {
      if (!this.requests.has(payload.requestId) && this.recentResultRequestIds.has(payload.requestId)) { rememberEnvelope(); return; }
      const request = this.requireRequest(payload.requestId, "call");
      if (request.callId !== payload.callId) throw new Error("Call response belongs to another microphone.");
      clearTimeout(request.timeout); this.requests.delete(payload.requestId);
      request.resolve(payload.state); rememberEnvelope(); return;
    }
    if (payload.kind === "message_speech_prepared") {
      if (!this.requests.has(payload.requestId) && this.recentResultRequestIds.has(payload.requestId)) { rememberEnvelope(); return; }
      const request = this.requireRequest(payload.requestId, "speechWarm");
      if (request.conversationId !== payload.conversationId || request.model !== payload.model) throw new Error("Voice preparation response does not match its request.");
      clearTimeout(request.timeout); this.requests.delete(payload.requestId);
      request.resolve(); rememberEnvelope(); return;
    }
    if (payload.kind === "message_speech_voice_status") {
      if (!this.requests.has(payload.requestId) && this.recentResultRequestIds.has(payload.requestId)) { rememberEnvelope(); return; }
      const request = this.requireRequest(payload.requestId, "speechVoice");
      if (request.conversationId !== payload.conversationId || request.model !== payload.model) throw new Error("Host voice status does not match its request.");
      clearTimeout(request.timeout); this.requests.delete(payload.requestId);
      request.resolve(payload.status); rememberEnvelope(); return;
    }
    if (payload.kind === "message_speech_sent" || payload.kind === "message_speech_streamed") {
      if (!this.requests.has(payload.requestId) && this.recentResultRequestIds.has(payload.requestId)) { rememberEnvelope(); return; }
      const request = this.requireRequest(payload.requestId, "speech");
      const binding = payload.kind === "message_speech_sent"
        ? (({ kind: _kind, audio: _audio, ...fields }) => fields)(payload)
        : (({ kind: _kind, ...fields }) => fields)(payload);
      if (await conversationWorkspaceValueDigest(binding) !== await conversationWorkspaceValueDigest(request.request)) {
        throw new Error("Speech response does not match its request.");
      }
      clearTimeout(request.timeout); this.requests.delete(payload.requestId);
      request.resolve(payload.kind === "message_speech_sent" ? payload.audio : { streamed: true });
      rememberEnvelope(); return;
    }
    if (payload.kind === "tool_result_image_sent" || payload.kind === "markdown_report_sent") {
      if (!this.requests.has(payload.requestId) && this.recentResultRequestIds.has(payload.requestId)) {
        rememberEnvelope();
        return;
      }
      const request = this.requireRequest(payload.requestId, payload.kind === "tool_result_image_sent" ? "image" : "report");
      const { kind: _kind, ...binding } = payload;
      if (await conversationWorkspaceValueDigest(binding)
        !== await conversationWorkspaceValueDigest(request.request)) {
        throw new Error("Saved result response does not match its request.");
      }
      clearTimeout(request.timeout);
      this.requests.delete(payload.requestId);
      request.resolve();
      rememberEnvelope();
      return;
    }
    if (payload.kind === "host_maintenance_result") {
      if (!this.requests.has(payload.requestId) && this.recentResultRequestIds.has(payload.requestId)) { rememberEnvelope(); return; }
      const request = this.requireRequest(payload.requestId, "maintenance");
      if ("operationId" in request.request && request.request.operationId !== payload.result.operationId) {
        throw new Error("Host update response does not match the requested operation.");
      }
      clearTimeout(request.timeout);
      this.requests.delete(payload.requestId);
      request.resolve(payload.result);
      rememberEnvelope();
      return;
    }
    if (payload.kind === "memory_result") {
      const request = this.requireRequest(payload.requestId, "memory");
      if (request.conversationId !== payload.conversationId) {
        throw new Error("Assistant memory response crossed conversation boundaries.");
      }
      clearTimeout(request.timeout);
      this.requests.delete(payload.requestId);
      request.resolve(payload.result);
      rememberEnvelope();
      return;
    }
    if (payload.kind === "recent_history") {
      const request = this.requireRequest(payload.requestId, "recentHistory");
      if (request.conversationId !== payload.conversationId) {
        throw new Error("Recent history response crossed conversation boundaries.");
      }
      clearTimeout(request.timeout);
      this.requests.delete(payload.requestId);
      request.resolve(payload.messages);
      rememberEnvelope();
      return;
    }
    if (payload.kind === "stream_delta") {
      this.store.applyStreamDelta(payload);
      rememberEnvelope();
      return;
    }
    if (payload.kind === "workspace_error") {
      // Auxiliary request errors belong to their controls, including late replies
      // after cancellation; they must not become conversation mutation alerts.
      if (payload.requestId && (this.recentResultRequestIds.has(payload.requestId) || this.requests.get(payload.requestId)?.kind === "maintenance")) {
        this.rejectRequest(payload.requestId, payload.message);
        rememberEnvelope();
        return;
      }
      this.store.addError(payload);
      if (payload.commandId && this.store.hasOutboxRecord(payload.commandId)) {
        if (payload.retryable) {
          this.store.markOutboxFailed(payload.commandId, payload.code);
        } else {
          this.store.markOutboxRejected(payload.commandId, payload.code);
        }
        await this.persistIntentCommit("mutation_rejected", payload.commandId);
      }
      if (payload.requestId) this.rejectRequest(payload.requestId, payload.message);
      rememberEnvelope();
      return;
    }
    throw new Error(`Unexpected host workspace payload: ${payload.kind}`);
  }

  private rejectRequest(requestId: string, message: string): void {
    const request = this.requests.get(requestId);
    if (!request) return;
    clearTimeout(request.timeout);
    this.requests.delete(requestId);
    request.reject(new Error(message));
  }

  private async sendRequest(
    payload: ConversationWorkspacePayload,
    request: RequestRecord,
  ): Promise<void> {
    if (!("requestId" in payload) || typeof payload.requestId !== "string") {
      throw new Error("Conversation workspace request id is required.");
    }
    const requestId = payload.requestId;
    const envelope = await this.sign(payload);
    // Memory and warm-history reads are reserved here; the rest were reserved by their callers.
    if (request.kind === "memory" || request.kind === "recentHistory") this.requests.set(requestId, request);
    else if (this.requests.get(requestId) !== request) return;
    try {
      await this.transport.send(envelope);
    } catch (error) {
      this.requests.delete(requestId);
      throw error;
    }
  }

  private async sendOneWay(payload: ConversationWorkspacePayload): Promise<void> {
    await this.transport.send(await this.sign(payload));
  }

  private async sign(payload: ConversationWorkspacePayload): Promise<ConversationWorkspaceEnvelope> {
    return signConversationWorkspaceEnvelope(this.identity, {
      targetDeviceId: this.hostDeviceId,
      pairingEpoch: this.pairingEpoch,
      hostEpoch: this.hostEpoch,
      payload,
      envelopeId: this.createId(),
      issuedAt: this.now(),
    });
  }

  private async trySendOutbox(commandId: string): Promise<boolean> {
    const record = this.store.outboxRecord(commandId);
    if (!record) {
      this.outboxLastAttemptAt.delete(commandId);
      return true;
    }
    if (this.outboxSends.has(commandId)) return false;
    this.outboxSends.add(commandId);
    this.outboxLastAttemptAt.set(commandId, Date.now());
    this.store.markOutboxSending(commandId);
    try {
      await this.transport.send(record.envelope);
      // A fast local or in-process transport can deliver the host ACK before
      // send() resolves. In that case acknowledge() has already removed the
      // exact outbox record and there is nothing left to return to pending.
      if (this.store.hasOutboxRecord(commandId)) {
        const current = this.store.outboxRecord(commandId);
        if (current?.state === "sending") {
          this.store.markOutboxPending(commandId);
        }
      }
      return true;
    } catch (error) {
      if (this.store.hasOutboxRecord(commandId)) {
        this.store.markOutboxFailed(commandId, error);
      }
      return false;
    } finally {
      this.outboxSends.delete(commandId);
    }
  }

  private requireRequest<TKind extends RequestRecord["kind"]>(
    requestId: string,
    kind: TKind,
  ): Extract<RequestRecord, { kind: TKind }> {
    const request = this.requests.get(requestId);
    if (!request || request.kind !== kind) {
      throw new Error("Conversation workspace response does not match an active request.");
    }
    return request as Extract<RequestRecord, { kind: TKind }>;
  }

  private async persistIntentCommit(
    reason: ConversationWorkspaceClientIntentCommit["reason"],
    commandId: string,
  ): Promise<void> {
    if (!this.persistClientIntent) return;
    await this.persistClientIntent({
      reason,
      commandId,
      intent: this.store.intentSnapshot(),
    });
  }
}

function outboxRecord(
  envelope: ConversationWorkspaceEnvelope,
  expectedAction: MutationAck["action"],
): ConversationWorkspaceOutboxRecord {
  const payload = envelope.payload;
  if (
    !("commandId" in payload)
    || typeof payload.commandId !== "string"
    || !("conversationId" in payload)
    || typeof payload.conversationId !== "string"
  ) {
    throw new Error("Conversation outbox accepts only durable commands.");
  }
  return {
    commandId: payload.commandId,
    conversationId: payload.conversationId,
    expectedAction,
    subjectDigest: envelope.payloadDigest,
    envelope,
    attempts: 0,
    state: "pending",
  };
}

function expectedMutationAction(
  payload: ConversationWorkspacePayload,
): MutationAck["action"] | undefined {
  switch (payload.kind) {
    case "cancel_run":
      return "run.cancelled";
    case "decide_approval":
      return "approval.applied";
    default:
      return undefined;
  }
}

function compareConversationSummary(left: ConversationSummary, right: ConversationSummary): number {
  return right.updatedAt.localeCompare(left.updatedAt)
    || right.conversationId.localeCompare(left.conversationId);
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort()
    .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
    .join(",")}}`;
}

