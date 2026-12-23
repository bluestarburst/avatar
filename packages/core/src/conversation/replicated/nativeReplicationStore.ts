import { z } from "zod";
import {
  PROFILE_TEMPLATE_STREAM_ID, PROVIDER_STREAM_ID, backgroundPolicyProblem, deviceRuntimeStateEventSchema, isReplicaStreamId, readDeviceRuntimeStateEvent, threadStreamId,
  type DeviceRuntimeStateEvent,
  type ApprovalStateEvent, type ReplicaEntryRef, type ReplicaLogEntry, type ReplicaStreamId, type ReplicatedEvent, type ReplicatedTranscript, type TurnEvent,
  type TurnProposeResultPayload,
} from "../replicatedHistoryContract.js";
import type { HistoryReplicationOptions } from "./historyReplication.js";
import type { SequencedTurnIntent, SequencedTurnOutbox, SequencedTurnProposal } from "./replicatedTurn.js";
import type { ReplicaHead, ReplicaIngestResult, ReplicationStore } from "./replicationStore.js";

/**
 * Requests understood by the native replica command
 * (`assistant_desktop_history_replica`, `assistant_mobile_history_replica`).
 * None carries a key, anchor or roster entry: the native layer resolves the
 * device's signing key, keychain marks and enrollment from its own credential
 * store, and every origin key from the replicated roster.
 */
export type NativeReplicaRequest =
  | { type: "status" }
  | { type: "initialize"; accountId: string; displayName: string }
  | { type: "sync_roster"; hostDisplayName: string }
  | { type: "restore_device"; deviceId: string; expectedRevokedAt: string }
  | { type: "frontier"; peerDeviceId: string }
  | { type: "export"; peerDeviceId: string; streamId: string; originDeviceId: string; fromSeq: string; maxEntries: number; maxBytes: number }
  | { type: "ingest"; peerDeviceId: string; entries: readonly ReplicaLogEntry[] }
  | { type: "author"; streamId: ReplicaStreamId; event: ReplicatedEvent }
  | { type: "accept_turn"; peerDeviceId: string; proposal: SequencedTurnProposal }
  | { type: "run_admission"; conversationId: string; turnId: string }
  | { type: "reserve_run_admission"; conversationId: string; turnId: string; executorEpoch: string; adapterId: string; sessionId: string }
  | { type: "pending_executor_turns"; executorEpoch: string }
  | { type: "has_spine_nodes"; conversationId: string; nodeIds: readonly string[] }
  | { type: "outbox_read"; turnId: string }
  | { type: "outbox_replace"; previous: SequencedTurnIntent | null; next: SequencedTurnIntent }
  | { type: "outbox_accept"; previous: SequencedTurnIntent; entry: ReplicaEntryRef }
  | { type: "outbox_pending"; executorDeviceId: string }
  | { type: "transcript"; conversationId: string }
  | { type: "projections" }
  | { type: "spine_heads"; conversationId: string }
  | { type: "approval_registers"; conversationId?: string }
  | { type: "roster" }
  | { type: "profile_templates" }
  | { type: "cloud_providers" }
  | { type: "model_configs" }
  | { type: "device_runtime_states" }
  | { type: "profile_materialized" }
  | { type: "mark_profile_materialized"; templateId: string }
  | { type: "forget_profile_materialized"; templateId: string }
  | { type: "profile_migration_status" }
  | { type: "complete_profile_migration" }
  | { type: "has_own_entry"; streamId: ReplicaStreamId; seq: string; digest: string }
  | { type: "forked_origin_streams"; originDeviceId: string };

export type NativeReplicaInvoke = (request: NativeReplicaRequest) => Promise<unknown>;

const id = z.string().min(1).max(128);
const seq = z.string().regex(/^(0|[1-9][0-9]{0,19})$/u);
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const streamId = z.custom<ReplicaStreamId>(isReplicaStreamId);
const head = z.object({ streamId, originDeviceId: id, headSeq: seq, headDigest: digest }).strict();
const statusSchema = z.object({ accountWorkspaceId: id, localDeviceId: id, writerId: id, authoringBlocked: z.boolean() }).strict().nullable();
const rejection = z.enum(["bad_signature", "unknown_origin", "revoked_cut", "chain_mismatch", "equivocation", "not_member", "schema"]);
const ingestSchema = z.object({
  outcome: z.enum(["applied", "pending_parents", "rejected"]),
  rejection: rejection.optional(),
  head: head.nullable(),
  authoringBlocked: z.boolean().optional(),
}).strict();
const entryRef = z.object({ streamId, originDeviceId: id, originSeq: seq, digest }).strict();
const turnResult = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("turn_accepted"), turnId: id, entry: entryRef }).strict(),
  z.object({ kind: z.literal("turn_stale_heads"), turnId: id, currentHeads: z.array(z.string().min(1)) }).strict(),
  z.object({ kind: z.literal("turn_rejected"), turnId: z.string(), code: z.enum(["not_member", "not_executor", "invalid"]) }).strict(),
]);
const exportSchema = z.object({ entries: z.array(z.custom<ReplicaLogEntry>(value => typeof value === "object" && value !== null)), complete: z.boolean() }).strict();
const runDecision = z.enum(["ready", "incomplete", "waiting_ancestor", "not_run_diverged"]);
const reservationSchema = z.object({ decision: runDecision, branchContext: z.string().optional() }).strict();
export type RunAdmissionDecision = z.infer<typeof runDecision>;
export type RunReservation = z.infer<typeof reservationSchema>;
const projectionSchema = z.object({ conversationId: id, projectionDigest: digest, completeness: z.enum(["complete", "incomplete"]).nullable(),
  lastActivityMs: z.number().int().nonnegative() }).strict();

export type NativeReplicaStatus = NonNullable<z.infer<typeof statusSchema>>;
export interface NativeProjectionSummary { conversationId: string; projectionDigest: string; completeness: "complete" | "incomplete" | null; lastActivityMs: number }

/**
 * The TS `ReplicationStore` over the native replica log. The Rust store is the
 * authorization boundary: it checks the delivering peer and every relayed
 * origin against the replicated roster and stream membership, verifies
 * signatures and chains with roster keys, and commits the log and the
 * materialized projection in one transaction before any method resolves.
 */
export class NativeReplicationStore implements ReplicationStore {
  private recovering?: Promise<void>;

  private constructor(
    private readonly invoke: NativeReplicaInvoke,
    private readonly accountId: string,
    private readonly displayName: string,
    private state: NativeReplicaStatus,
  ) {}

  get accountWorkspaceId(): string { return this.state.accountWorkspaceId; }
  get localDeviceId(): string { return this.state.localDeviceId; }
  /** True only while a restored or forked log could not be replaced. History stays readable. */
  get authoringBlocked(): boolean { return this.state.authoringBlocked; }

  static async status(invoke: NativeReplicaInvoke): Promise<NativeReplicaStatus | null> {
    return statusSchema.parse(await invoke({ type: "status" }));
  }

  /**
   * Join the signed-in account's workspace with this device's own identity. Every
   * device does this for itself; history of another account is dropped. A log
   * that was restored from a backup or forked is replaced here, natively; the
   * device stays the same.
   */
  static async open(invoke: NativeReplicaInvoke, accountId: string, displayName: string): Promise<NativeReplicationStore> {
    return new NativeReplicationStore(invoke, accountId, displayName, await this.initialize(invoke, accountId, displayName));
  }

  private static async initialize(invoke: NativeReplicaInvoke, accountId: string, displayName: string): Promise<NativeReplicaStatus> {
    const status = statusSchema.parse(await invoke({ type: "initialize", accountId, displayName }));
    if (!status) throw new Error("Replicated history could not be initialized.");
    return status;
  }

  /** Go on in a new log after a peer showed this one was restored or forked. */
  private recover(): Promise<void> {
    this.recovering ??= NativeReplicationStore.initialize(this.invoke, this.accountId, this.displayName)
      .then(status => { this.state = status; })
      .finally(() => { this.recovering = undefined; });
    return this.recovering;
  }

  async readFrontier(peerDeviceId: string): Promise<readonly ReplicaHead[]> {
    return z.array(head).parse(await this.invoke({ type: "frontier", peerDeviceId }));
  }

  async exportMissing(
    peerDeviceId: string,
    range: { streamId: ReplicaStreamId; originDeviceId: string; fromSeq: string; maxEntries: number; maxBytes: number },
  ): Promise<{ entries: ReplicaLogEntry[]; complete: boolean }> {
    return exportSchema.parse(await this.invoke({ type: "export", peerDeviceId, ...range }));
  }

  async ingestBatch(peerDeviceId: string, entries: readonly ReplicaLogEntry[]): Promise<ReplicaIngestResult> {
    if (peerDeviceId === this.localDeviceId) throw new Error("Local entries are authored, not ingested.");
    const result = ingestSchema.parse(await this.invoke({ type: "ingest", peerDeviceId, entries }));
    if (result.authoringBlocked) {
      this.state = { ...this.state, authoringBlocked: true };
      await this.recover();
    }
    return {
      outcome: result.outcome,
      head: result.head,
      ...(result.rejection ? { rejection: result.rejection } : {}),
      ...(result.authoringBlocked && !this.authoringBlocked ? { writerRenewed: true } : {}),
    };
  }

  async hasOwnEntry(streamId: ReplicaStreamId, entrySeq: string, entryDigest: string): Promise<boolean> {
    return z.boolean().parse(await this.invoke({
      type: "has_own_entry", streamId, seq: entrySeq, digest: entryDigest,
    }));
  }

  async forkedOriginStreams(originDeviceId: string): Promise<readonly ReplicaHead[]> {
    return z.array(head).parse(await this.invoke({ type: "forked_origin_streams", originDeviceId }));
  }

  async author(stream: ReplicaStreamId, event: ReplicatedEvent): Promise<ReplicaIngestResult> {
    if (event.kind === "device_runtime_state") {
      if (stream !== PROFILE_TEMPLATE_STREAM_ID) throw new Error("Runtime state belongs on the profiles stream.");
      event = deviceRuntimeStateEventSchema.parse(event);
    }
    const response = z.object({ entry: z.unknown(), outcome: ingestSchema }).strict()
      .parse(await this.invoke({ type: "author", streamId: stream, event }));
    return { outcome: response.outcome.outcome, head: response.outcome.head };
  }

  /** Executor side of D2; the author is the peer that signed the envelope. */
  async acceptTurn(proposal: SequencedTurnProposal): Promise<TurnProposeResultPayload> {
    return turnResult.parse(await this.invoke({
      type: "accept_turn", peerDeviceId: proposal.turn.authorDeviceId, proposal,
    })) as TurnProposeResultPayload;
  }

  /** Host only: may this turn still run here? Read-only. */
  async runAdmission(conversationId: string, turnId: string): Promise<RunAdmissionDecision> {
    return reservationSchema.parse(await this.invoke({ type: "run_admission", conversationId, turnId })).decision;
  }

  /** Host only: record the turn as sent to this session, with the history that session lacks. */
  async reserveRunAdmission(conversationId: string, turnId: string, executorEpoch: string, adapterId: string, sessionId: string): Promise<RunReservation> {
    return reservationSchema.parse(
      await this.invoke({ type: "reserve_run_admission", conversationId, turnId, executorEpoch, adapterId, sessionId }),
    );
  }

  /** Host only: turns naming this executor that it has not admitted yet, in order. */
  async pendingExecutorTurns(executorEpoch: string): Promise<TurnEvent[]> {
    return z.array(z.custom<TurnEvent>(value => typeof value === "object" && value !== null))
      .parse(await this.invoke({ type: "pending_executor_turns", executorEpoch }));
  }

  async hasSpineNodes(conversationId: string, nodeIds: readonly string[]): Promise<boolean> {
    return z.boolean().parse(await this.invoke({ type: "has_spine_nodes", conversationId, nodeIds }));
  }

  async spineHeads(conversationId: string): Promise<string[]> {
    return z.array(z.string().min(1)).parse(await this.invoke({ type: "spine_heads", conversationId }));
  }

  /** The latest `approval_state` of each approval in one thread, or in every thread. */
  async approvalRegisters(conversationId?: string): Promise<ApprovalStateEvent[]> {
    return z.array(z.custom<ApprovalStateEvent>(value => typeof value === "object" && value !== null
      && (value as ApprovalStateEvent).kind === "approval_state"))
      .parse(await this.invoke({ type: "approval_registers", ...(conversationId ? { conversationId } : {}) }));
  }

  async transcript(conversationId: string): Promise<ReplicatedTranscript | null> {
    const value = await this.invoke({ type: "transcript", conversationId });
    if (value === null) return null;
    const transcript = value as ReplicatedTranscript;
    if (transcript?.contract !== "assistant.replicated-transcript/1" || transcript.conversationId !== conversationId
      || !Array.isArray(transcript.items)) throw new Error("Native store returned an invalid transcript.");
    if (transcript.metadata !== undefined) {
      z.object({ title: z.string().optional(), archived: z.boolean().optional(), task: z.unknown().optional() }).strict().parse(transcript.metadata);
    }
    return transcript;
  }

  async projections(): Promise<NativeProjectionSummary[]> {
    return z.array(projectionSchema).parse(await this.invoke({ type: "projections" }));
  }

  /** Includes tombstones so materializers can remove previously applied profiles. */
  async profileTemplates(): Promise<Array<import("../replicatedHistoryContract.js").ProfileTemplatePutEvent | import("../replicatedHistoryContract.js").ProfileTemplateRemovedEvent>> {
    const template = z.object({
      templateId: id, displayName: z.string().min(1).max(256), description: z.string(), instructions: z.string(),
      protected: z.boolean(), spawnDeviceIds: z.array(id).max(32), modelConfigId: z.string().min(1).max(64),
      startingTemplate: z.enum(["general", "research", "coding", "vision"]).nullable(),
      showThinking: z.boolean().optional(),
      avatarReplyLength: z.enum(["sentences-1-2", "sentences-3-4", "paragraph", "detailed"]).optional(),
      maxVramGb: z.number().min(1).max(512).nullable().optional(),
      background: z.object({
        purpose: z.enum(["curiosity", "personality"]), enabled: z.boolean(), ownerDeviceId: z.string().min(1).max(128),
        idleSeconds: z.number().int(), intervalMinutes: z.number().int(),
      }).strict().optional(),
    }).strict().superRefine((value, context) => {
      const problem = value.background === undefined ? null : backgroundPolicyProblem(value.templateId, value.spawnDeviceIds, value.background);
      if (problem) context.addIssue({ code: "custom", message: problem, path: ["background"] });
    });
    return z.array(z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("profile_template_put"), template }).strict(),
      z.object({ kind: z.literal("profile_template_removed"), templateId: id }).strict(),
    ])).parse(await this.invoke({ type: "profile_templates" }));
  }

  async putProfileTemplate(template: import("../replicatedHistoryContract.js").ProfileTemplate): Promise<void> {
    const result = await this.author(PROFILE_TEMPLATE_STREAM_ID, { kind: "profile_template_put", template });
    if (result.outcome !== "applied") throw new Error("The profile template could not be saved.");
  }

  async materializedProfileIds(): Promise<string[]> {
    return z.array(z.string()).parse(await this.invoke({ type: "profile_materialized" }));
  }
  async markProfileMaterialized(templateId: string): Promise<void> {
    await this.invoke({ type: "mark_profile_materialized", templateId });
  }
  async forgetProfileMaterialized(templateId: string): Promise<void> {
    await this.invoke({ type: "forget_profile_materialized", templateId });
  }

  async profileMigrationComplete(): Promise<boolean> {
    return z.boolean().parse(await this.invoke({ type: "profile_migration_status" }));
  }

  async completeProfileMigration(): Promise<void> {
    await this.invoke({ type: "complete_profile_migration" });
  }

  /** A migration import: the lowest class, so it never overrides a put or a tombstone. */
  async importProfileTemplate(template: import("../replicatedHistoryContract.js").ProfileTemplate): Promise<void> {
    const result = await this.author(PROFILE_TEMPLATE_STREAM_ID, { kind: "profile_template_imported", template });
    if (result.outcome !== "applied") throw new Error("The profile template could not be imported.");
  }

  /** Removes messages from a thread's transcript on every device. */
  async removeMessages(conversationId: string, messageIds: readonly string[]): Promise<void> {
    const ids = [...new Set(messageIds)];
    if (ids.length === 0 || ids.length > 64 || ids.some(id => !id || id.length > 256)) {
      throw new Error("Name 1 to 64 messages to delete.");
    }
    const result = await this.author(threadStreamId(conversationId), { kind: "message_removed", conversationId, messageIds: ids });
    if (result.outcome === "rejected") throw new Error("The messages could not be deleted.");
  }

  async removeProfileTemplate(templateId: string): Promise<void> {
    const result = await this.author(PROFILE_TEMPLATE_STREAM_ID, { kind: "profile_template_removed", templateId });
    if (result.outcome !== "applied") throw new Error("The profile template could not be removed.");
  }

  /** Host only: introduce newly paired devices and revoke unpaired ones. */
  async syncRoster(hostDisplayName: string): Promise<void> {
    await this.invoke({ type: "sync_roster", hostDisplayName });
  }

  /** Names and platform from the signed account roster. Reachability is owned by OpenRTC. */
  async accountDevices(): Promise<Array<{ deviceId: string; displayName: string; platform: string | null; revoked: boolean; forked: boolean; signingPublicKey?: JsonWebKey }>> {
    return z.array(z.object({
      deviceId: id, displayName: z.string(), platform: z.string().nullish().transform(value => value ?? null), revoked: z.boolean(), forked: z.boolean(),
      signingPublicKey: z.object({ kty: z.literal("EC"), crv: z.literal("P-256"), x: z.string().min(1), y: z.string().min(1) }).strict().optional(),
    })).parse(await this.invoke({ type: "roster" }));
  }

  async cloudProviders(): Promise<Array<import("../replicatedHistoryContract.js").CloudProviderPutEvent | import("../replicatedHistoryContract.js").CloudProviderRemovedEvent>> {
    const sealed = z.object({
      algorithm: z.literal("p256-aes-256-gcm"),
      iv: z.string().min(1).max(64),
      ciphertext: z.string().min(1).max(65536),
      envelopes: z.array(z.object({
        deviceId: id,
        ephemeralPublicKey: z.object({ kty: z.literal("EC"), crv: z.literal("P-256"), x: z.string().min(1), y: z.string().min(1) }).strict(),
        iv: z.string().min(1).max(64),
        wrappedKey: z.string().min(1).max(512),
      }).strict()).max(64),
    }).strict();
    return z.array(z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("cloud_provider_put"), providerId: id, label: z.string().min(1).max(128), sealed }).strict(),
      z.object({ kind: z.literal("cloud_provider_removed"), providerId: id }).strict(),
    ])).parse(await this.invoke({ type: "cloud_providers" }));
  }

  async modelConfigs(): Promise<Array<import("../replicatedHistoryContract.js").ModelConfigPutEvent | import("../replicatedHistoryContract.js").ModelConfigRemovedEvent>> {
    const entry = z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("cloud"), provider: z.string().min(1).max(128), model: z.string().min(1).max(128) }).strict(),
      z.object({
        kind: z.literal("local"), deviceId: id, engine: z.string().min(1).max(128), model: z.string().min(1).max(128),
        whenShort: z.enum(["skip", "slow"]).optional(),
      }).strict(),
    ]);
    const dynamic = z.object({
      firstTokenMs: z.number().int().min(100).max(600_000),
      minContextTokens: z.number().int().min(4096).max(16 * 1024 * 1024),
      minTokensPerSecond: z.number().min(0).max(10_000),
    }).strict();
    return z.array(z.discriminatedUnion("kind", [
      z.object({
        kind: z.literal("model_config_put"), configId: id, name: z.string().min(1).max(128), entries: z.array(entry).max(16),
        dynamic: dynamic.optional(),
      }).strict(),
      z.object({ kind: z.literal("model_config_removed"), configId: id }).strict(),
    ])).parse(await this.invoke({ type: "model_configs" }));
  }

  async deviceRuntimeStates(): Promise<DeviceRuntimeStateEvent[]> {
    return z.array(z.unknown()).parse(await this.invoke({ type: "device_runtime_states" }))
      .flatMap(row => readDeviceRuntimeStateEvent(row) ?? []);
  }

  async putDeviceRuntimeState(snapshot: DeviceRuntimeStateEvent["snapshot"]): Promise<void> {
    const result = await this.author(PROFILE_TEMPLATE_STREAM_ID, { kind: "device_runtime_state", deviceId: snapshot.deviceId, snapshot });
    if (result.outcome !== "applied") throw new Error("The device runtime state could not be saved.");
  }

  async putModelConfig(config: import("../modelConfigs.js").ModelConfig): Promise<void> {
    const result = await this.author(PROFILE_TEMPLATE_STREAM_ID, { kind: "model_config_put", ...config });
    if (result.outcome !== "applied") throw new Error("The model config could not be saved.");
  }

  async removeModelConfig(configId: string): Promise<void> {
    if (configId === "default") throw new Error("The Default config stays.");
    const result = await this.author(PROFILE_TEMPLATE_STREAM_ID, { kind: "model_config_removed", configId });
    if (result.outcome !== "applied") throw new Error("The model config could not be removed.");
  }

  async putCloudProvider(provider: { providerId: string; label: string; sealed: import("../cloudProviders.js").SealedCloudProvider }): Promise<void> {
    const result = await this.author(PROVIDER_STREAM_ID, { kind: "cloud_provider_put", ...provider });
    if (result.outcome !== "applied") throw new Error("The provider key could not be saved.");
  }

  async removeCloudProvider(providerId: string): Promise<void> {
    const result = await this.author(PROVIDER_STREAM_ID, { kind: "cloud_provider_removed", providerId });
    if (result.outcome !== "applied") throw new Error("The provider key could not be removed.");
  }

  async pendingTurnIds(executorDeviceId: string): Promise<readonly string[]> {
    return z.array(z.string()).parse(await this.invoke({ type: "outbox_pending", executorDeviceId }));
  }

  /** Durable, fenced outbox for sequenced proposals. */
  readonly outbox: SequencedTurnOutbox = {
    read: async turnId => {
      const value = await this.invoke({ type: "outbox_read", turnId });
      return value === null ? undefined : value as SequencedTurnIntent;
    },
    replace: async (previous, next) => z.boolean().parse(await this.invoke({
      type: "outbox_replace", previous: previous ?? null, next,
    })),
    accept: async (previous, entry) => {
      z.boolean().parse(await this.invoke({ type: "outbox_accept", previous, entry }));
    },
    hasSpineNodes: (conversationId, nodeIds) => this.hasSpineNodes(conversationId, nodeIds),
  };
}

/**
 * The `turns` option of HistoryReplication over the native store. An accepted
 * proposal is durable in the executor's log before `onAccepted` admits it to
 * the harness and before the ACK is sent.
 */
export function nativeReplicatedTurns(
  store: NativeReplicationStore,
  options: { onAccepted?(turn: TurnEvent): Promise<void> } = {},
): NonNullable<HistoryReplicationOptions["turns"]> {
  return {
    outbox: store.outbox,
    appendOffline: async turn => {
      const result = await store.author(threadStreamId(turn.conversationId), turn);
      if (result.outcome === "rejected") throw new Error("This message could not be saved.");
    },
    accept: async proposal => {
      const result = await store.acceptTurn(proposal);
      if (result.kind === "turn_accepted") await options.onAccepted?.(proposal.turn);
      return result;
    },
    pendingTurnIds: executor => store.pendingTurnIds(executor),
  };
}
