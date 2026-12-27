import {
  DEFAULT_AGENT_ID, NativeReplicationStore, conversationWorkspaceValueDigest, profileModelConfigId, selectHostFromProfilePriority, nativeReplicatedTurns, readLogWorkspace, type LogConversation, type LogWorkspaceAgent, recordTaskReport, recordTaskBrief, recordTaskStarted, taskTitle,
  type ConversationWorkspaceEnvelope, type HistoryReplicationOptions, type NativeReplicaInvoke,
  type PairedDeviceRecord, type ReplicatedTranscript, type ReplicatedTurnEvent, type ReplicationPeer,
} from "@assistant/core/conversation";
import type { ConversationHostServiceOptions } from "../conversationHostService.js";
import { readProfileModelConfig } from "../settings/applyModelRoute.js";
import { voiceCallMessageId } from "@assistant/beautiful-ui/site/voiceCalls";

/** The subset of the OpenRTC mesh snapshot the replication triggers read. */
export interface SettledRouteSnapshot {
  connectedDevices: readonly { deviceId: string; platform?: string }[];
  applicationRouteRevision?: number;
}

export interface DesktopHistoryReplicationOptions {
  invoke: NativeReplicaInvoke;
  /** The signed-in account; every device of it shares one history. */
  accountId: string;
  hostDeviceId: string;
  hostDisplayName: string;
  listPairedDevices(): Promise<readonly PairedDeviceRecord[]>;
  /** Current settled OpenRTC routes; owned and repaired only by OpenRTC. */
  routes(): SettledRouteSnapshot;
  send(envelope: ConversationWorkspaceEnvelope): Promise<void>;
  /** Advertise a register this host just wrote outside a conversation commit. */
  committed(): Promise<void>;
}

const APPROVAL_REVISION = {
  pending: "1", allowed_once: "2", allowed_session: "2", allowed_always: "2", denied_once: "2", denied_always: "2",
  applied: "3", cancelled: "4", expired: "4",
} as const;

export interface DesktopHistoryReplication {
  hasRemoteExecutor(conversationId: string): Promise<boolean>;
  store: NativeReplicationStore;
  /**
   * See `ConversationHostServiceOptions.replicatedExecution`. Absent
   * while this database may not author, so local prompts keep working.
   */
  execution?: NonNullable<ConversationHostServiceOptions["replicatedExecution"]>;
  /** For `ConversationWorkspaceHostProtocolOptions.replication`. */
  protocolOptions: Omit<HistoryReplicationOptions, "identity" | "consume">;
  /** Re-read the paired roster after enrollment or revocation, and sign it into the log. */
  refreshPairings(): Promise<void>;
  /**
   * Peers whose route became settled since the last observation. The caller
   * hands each to `ConversationWorkspaceHostProtocol.replicaPeerReady`.
   */
  newlySettledPeers(snapshot: SettledRouteSnapshot): string[];
  transcript(conversationId: string): Promise<ReplicatedTranscript | null>;
  /** The threads of the log, as the UI reads them. */
  readLog(agent: LogWorkspaceAgent): Promise<LogConversation[]>;
  /** Notified after any durable replica change (ingest, accept, local mirror). */
  subscribe(listener: () => void): () => void;
  /** Notify subscribers after an out-of-band native replica commit (e.g. avatar). */
  notifyChanged(): void;
}

function parseKey(value: string): JsonWebKey | undefined {
  try {
    const key = JSON.parse(value) as JsonWebKey;
    return key.kty === "EC" && key.crv === "P-256" ? key : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The desktop host's side of replicated history. It adds no
 * dialing, retry timer or connection registry: replication starts only from a
 * settled route (OpenRTC), a local commit, or a peer's advertisement.
 */
export async function createDesktopHistoryReplication(
  options: DesktopHistoryReplicationOptions,
): Promise<DesktopHistoryReplication> {
  const store = await NativeReplicationStore.open(options.invoke, options.accountId, options.hostDisplayName);
  if (store.localDeviceId !== options.hostDeviceId) {
    throw new Error("Replicated history belongs to another host identity.");
  }
  let peers = new Map<string, ReplicationPeer>();
  const loadPeers = async () => {
    const next = new Map<string, ReplicationPeer>();
    for (const record of await options.listPairedDevices()) {
      const signingPublicKey = parseKey(record.signingPublicKey);
      if (record.revokedAt || !record.pairingEpoch || !signingPublicKey) continue;
      next.set(record.deviceId, { deviceId: record.deviceId, signingPublicKey, pairingEpoch: record.pairingEpoch });
    }
    peers = next;
  };
  const refreshPairings = async () => {
    await loadPeers();
    // The roster is signed from the same rows, so a device the host just paired
    // or unpaired is introduced or revoked for everyone.
    if (!store.authoringBlocked) await store.syncRoster(options.hostDisplayName);
    changed();
  };
  await loadPeers();
  const listeners = new Set<() => void>();
  const changed = () => { for (const listener of listeners) listener(); };
  // Same store, observed: listeners run only after the native commit resolved.
  const observedStore: Pick<
    NativeReplicationStore,
    "accountWorkspaceId" | "readFrontier" | "exportMissing" | "ingestBatch" | "hasOwnEntry" | "forkedOriginStreams"
  > = {
    accountWorkspaceId: store.accountWorkspaceId,
    readFrontier: peer => store.readFrontier(peer),
    exportMissing: (peer, range) => store.exportMissing(peer, range),
    hasOwnEntry: (streamId, seq, digest) => store.hasOwnEntry(streamId, seq, digest),
    forkedOriginStreams: originDeviceId => store.forkedOriginStreams(originDeviceId),
    ingestBatch: async (peer, entries) => {
      const result = await store.ingestBatch(peer, entries);
      // A recorded fork changes what Devices shows, although the page is rejected.
      if (result.outcome !== "rejected" || result.rejection === "equivocation") changed();
      return result;
    },
  };
  // An accepted turn is durable; the host service admits it from the log.
  const turns = nativeReplicatedTurns(store, { onAccepted: async () => changed() });
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  };
  // The composer and submission must agree about who runs a turn.
  const selectExecutor = async (conversationId: string) => {
    const profileId = conversationId.split(":task:")[0] || conversationId;
    const profile = (await store.profileTemplates()).find(row =>
      row.kind === "profile_template_put" && row.template.templateId === profileId);
    const template = profile?.kind === "profile_template_put" ? profile.template : undefined;
    // A specialist with no template has no config; only Avatar may run the shared default.
    const configId = profileModelConfigId(profileId, template);
    const config = configId ? await readProfileModelConfig(store, configId) : undefined;
    const connected = options.routes().connectedDevices.filter(device => peers.has(device.deviceId));
    const { hostDeviceId } = selectHostFromProfilePriority({
      candidates: [{ deviceId: store.localDeviceId }, ...connected],
      currentHostDeviceId: store.localDeviceId,
      agent: template, modelConfig: config,
    });
    return { hostDeviceId, template };
  };
  const execution: DesktopHistoryReplication["execution"] = store.authoringBlocked ? undefined : {
    readRunAdmission: run => store.runAdmission(run.conversationId, run.userMessageId),
    reserveSessionRun: (run, executorEpoch, adapterId, sessionId) =>
      store.reserveRunAdmission(run.conversationId, run.userMessageId, executorEpoch, adapterId, sessionId),
    recordDiverged: async (run, executorEpoch) => {
      const result = await store.author(`thread:${run.conversationId}`, {
        kind: "run_state", conversationId: run.conversationId, runId: run.runId, turnNodeId: run.userMessageId,
        executorDeviceId: store.localDeviceId, executorEpoch, revision: "1", state: "not_run_diverged", errorCode: null,
      });
      if (result.outcome === "rejected") throw new Error("The overtaken message could not be recorded.");
      changed();
      await options.committed();
    },
    recordAdmitted: async (run, executorEpoch) => {
      if (!await store.hasSpineNodes(run.conversationId, [run.userMessageId])) return;
      const result = await store.author(`thread:${run.conversationId}`, {
        kind: "run_state", conversationId: run.conversationId, runId: run.runId, turnNodeId: run.userMessageId,
        executorDeviceId: store.localDeviceId, executorEpoch, revision: "1", state: "queued", errorCode: null,
      });
      if (result.outcome === "rejected") throw new Error("The admitted turn could not be recorded.");
      changed();
      await options.committed();
    },
    recordRunState: async (run, state, executorEpoch, errorCode) => {
      if (!await store.hasSpineNodes(run.conversationId, [run.userMessageId])) return;
      const result = await store.author(`thread:${run.conversationId}`, {
        kind: "run_state", conversationId: run.conversationId, runId: run.runId, turnNodeId: run.userMessageId,
        executorDeviceId: store.localDeviceId, executorEpoch, revision: String(Date.now()), state, errorCode,
      });
      if (result.outcome === "rejected") throw new Error("The run state could not be recorded.");
      changed();
      await options.committed();
    },
    recordTask: async event => {
      // Hermes owns the delegation; this only records it. A worker started from a
      // task thread, or from a thread this device does not execute, has no parent here.
      if (event.parentThreadId.includes(":task:") || !event.parentThreadId) return;
      // The source turn is attribution only, so one the parent thread does not hold is left out.
      const parentTurnId = event.phase === "started" && event.parentTurnId
        && await store.hasSpineNodes(event.parentThreadId, [event.parentTurnId]) ? event.parentTurnId : null;
      const session = { agentId: event.parentThreadId, taskId: event.taskId, deviceId: store.localDeviceId,
        title: taskTitle(event.brief), parentTurnId,
        ...(event.phase === "started" && event.profileId ? { profileId: event.profileId } : {}) };
      if (event.phase === "started") {
        await recordTaskStarted(store, session);
        // The brief opens the task thread, taken by this executor: Hermes is already running it,
        // and its reply and run state follow like any other turn's.
        await recordTaskBrief(store, session, { ...event, brief: event.turnBrief ?? event.brief });
      }
      else await recordTaskReport(store, session, { state: event.state, summary: event.summary, nowMs: Date.now() });
      changed();
      await options.committed();
    },
    recordSettled: async ({ run, reply }, executorEpoch) => {
      // Diverged turns have their own transcript notice.
      if (run.errorCode === "not_run_diverged") return;
      if (!await store.hasSpineNodes(run.conversationId, [run.userMessageId])) return;
      const stream = `thread:${run.conversationId}` as const;
      // A paused worker that resumes settles again, and the later settlement wins.
      const base = { conversationId: run.conversationId, runId: run.runId, executorDeviceId: store.localDeviceId, executorEpoch, revision: String(Date.now()) };
      const logged = await store.author(stream, {
        kind: "reply_revision", ...base, replyTo: run.userMessageId, messageId: reply.messageId, status: reply.status,
        text: reply.text,
        parts: reply.parts.map(({ messageId: _messageId, ordinal: _ordinal, ...part }) => part),
        finishReason: reply.finishReason,
        ...(reply.route ? { route: reply.route } : {}),
        ...(reply.metrics ? { metrics: reply.metrics } : {}),
      });
      const state = await store.author(stream, {
        kind: "run_state", ...base, turnNodeId: run.userMessageId, state: run.state, errorCode: run.errorCode ?? null,
      });
      if (logged.outcome === "rejected" || state.outcome === "rejected") throw new Error("The settled run could not be recorded.");
      changed();
      await options.committed();
    },
    recordApproval: async (approval, executorEpoch) => {
      const result = await store.author(`thread:${approval.conversationId}`, {
        kind: "approval_state", ...approval, executorDeviceId: store.localDeviceId, executorEpoch,
        revision: APPROVAL_REVISION[approval.status],
      });
      if (result.outcome === "rejected") throw new Error("The approval could not be recorded.");
      changed();
      await options.committed();
    },
    approvalRegisters: conversationId => store.approvalRegisters(conversationId),
    closeApprovals: async (conversationId, runId, executorEpoch, live) => {
      for (const register of await store.approvalRegisters(conversationId ?? undefined)) {
        if (register.status !== "pending" || register.executorDeviceId !== store.localDeviceId
          || (runId !== null && register.runId !== runId) || live?.has(register.runId)) continue;
        const result = await store.author(`thread:${register.conversationId}`, {
          ...register, status: "cancelled", executorEpoch, revision: APPROVAL_REVISION.cancelled,
        });
        if (result.outcome === "rejected") throw new Error("The approval could not be closed.");
      }
      changed();
      await options.committed();
    },
    transcript: conversationId => store.transcript(conversationId),
    readLog: agent => readLogWorkspace(store, agent),
    recordCompletion: async (conversationId, messageId, text, resultReports) => {
      const result = await store.author(`thread:${conversationId}`, {
        kind: "turn", conversationId, nodeId: messageId, parents: await store.spineHeads(conversationId),
        authorDeviceId: store.localDeviceId, role: "system",
        authoredHlc: { wallMs: Date.now(), counter: 0, deviceId: store.localDeviceId },
        executorDeviceId: null, runId: null, expectedExecutorEpoch: null, text: text || " ", admission: "offline",
        ...(resultReports.length ? { resultReports } : {}),
      });
      if (result.outcome === "rejected") throw new Error("The agent's message could not be recorded.");
      changed();
      await options.committed();
    },
    agentProfile: async conversationId => {
      // General is Hermes' root default profile; Conversation (assistant-companion) and
      // named profiles run through their own Hermes profile via stock ACP -> Gateway.
      if (conversationId === "default") return undefined;
      if (conversationId === DEFAULT_AGENT_ID) return DEFAULT_AGENT_ID;
      const rows = await store.profileTemplates();
      return rows.some(row => row.kind === "profile_template_put" && row.template.templateId === conversationId) ? conversationId : undefined;
    },
    agentShowsThinking: async profileId => (await store.profileTemplates()).some(row =>
      row.kind === "profile_template_put" && row.template.templateId === profileId && row.template.showThinking === true),
    submitLocalTurn: async (conversationId, body, callId) => {
      const newId = () => callId ? voiceCallMessageId(callId) : globalThis.crypto.randomUUID();
      const nodeId = newId();
      const runId = newId();
      const { hostDeviceId, template } = await selectExecutor(conversationId);
      // Preserve the intended offline executor when no permitted computer is reachable.
      const executorDeviceId = hostDeviceId ?? template?.spawnDeviceIds[0];
      const turn: ReplicatedTurnEvent = {
        kind: "turn", conversationId, nodeId, parents: await store.spineHeads(conversationId),
        authorDeviceId: store.localDeviceId, role: "user",
        authoredHlc: { wallMs: Date.now(), counter: 0, deviceId: store.localDeviceId },
        executorDeviceId: executorDeviceId ?? store.localDeviceId, runId, expectedExecutorEpoch: null, text: body, admission: "offline",
      };
      await turns.appendOffline!(turn);
      changed();
      // The turn is accepted once it is in the log. Telling other devices must neither hold it in the composer nor
      // report it unsent, which would invite sending it twice.
      void options.committed().catch(() => undefined);
      return { nodeId, runId };
    },
    removeMessages: async (conversationId, messageIds) => {
      await store.removeMessages(conversationId, messageIds);
      changed();
      void options.committed().catch(() => undefined);
    },
    pendingTurns: async executorEpoch => Promise.all(
      (await store.pendingExecutorTurns(executorEpoch)).map(turn => acceptedTurnPrompt(turn, Date.now())),
    ),
    subscribe,
  };
  const settled = (deviceId: string) => options.routes().connectedDevices.some(device => device.deviceId === deviceId);
  let observedRevision = -1;
  let observed = new Set<string>();
  return {
    store,
    async hasRemoteExecutor(conversationId) {
      if (!execution) return false;
      const { hostDeviceId } = await selectExecutor(conversationId);
      return Boolean(hostDeviceId && hostDeviceId !== store.localDeviceId);
    },
    execution,
    protocolOptions: {
      store: observedStore,
      // A replication peer is a paired, unrevoked device on a settled route.
      // The native store re-checks the replicated roster and membership.
      settledPeer: deviceId => settled(deviceId) ? peers.get(deviceId) : undefined,
      settledDeviceIds: () => options.routes().connectedDevices.map(device => device.deviceId).filter(id => peers.has(id)),
      streamsConversations: deviceId => {
        // Controllers (phone + browser) enroll with a host epoch and reject
        // peer subscriptions stamped with the account workspace id.
        const platform = options.routes().connectedDevices.find(device => device.deviceId === deviceId)?.platform;
        return platform !== "ios" && platform !== "android" && platform !== "browser";
      },
      send: options.send,
      turns: {
        ...turns,
        appendOffline: async turn => { await turns.appendOffline!(turn); changed(); },
      },
    },
    refreshPairings,
    newlySettledPeers(snapshot) {
      const revision = snapshot.applicationRouteRevision ?? 0;
      const current = new Set(snapshot.connectedDevices.map(device => device.deviceId).filter(id => peers.has(id)));
      const ready = revision !== observedRevision
        ? [...current]
        : [...current].filter(id => !observed.has(id));
      observedRevision = revision;
      observed = current;
      return ready;
    },
    transcript: conversationId => store.transcript(conversationId),
    readLog: agent => readLogWorkspace(store, agent),
    subscribe,
    notifyChanged: changed,
  };
}

/** Commit input for an accepted replicated turn, keyed by its node id. */
export async function acceptedTurnPrompt(turn: ReplicatedTurnEvent, nowMs: number) {
  if (!turn.runId || turn.role !== "user") throw new Error("Only user turns run.");
  return {
    commandId: turn.nodeId,
    subjectDigest: await conversationWorkspaceValueDigest(turn),
    conversationId: turn.conversationId,
    senderDeviceId: turn.authorDeviceId,
    userMessageId: turn.nodeId,
    assistantMessageId: `${turn.runId}:reply`,
    runId: turn.runId,
    text: turn.text,
    harnessKind: "hermes" as const,
    createdAtMs: nowMs,
  };
}
