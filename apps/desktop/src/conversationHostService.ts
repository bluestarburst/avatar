import { ConversationWorkspaceRepositoryError, DEFAULT_AGENT_ID, appendTranscriptText, mainThreadId, taskThreadId, transcriptMessages, type LogConversation, type LogWorkspaceAgent, type MarkdownReport, type ReplicatedTranscript, type ReplyMetrics, type RunAdmissionDecision, type RunReservation } from "@assistant/core/conversation";
import type {
  CompanionConfiguration,
  CompanionStatus,
  HarnessBackgroundTurn,
  HarnessAdapter,
  HarnessTurnNotice,
  PersonaControlResult,
  HarnessCompletion,
  HarnessEvent,
  PermissionDecision,
} from "@assistant/adapters/browser";
import { CompanionGatewayUnavailableError, HarnessNativeHumanOutcomeError, HarnessOutcomeUnknownError } from "@assistant/adapters/browser";
import { assistantTaskContext, assistantTaskSummary, isAssistantTaskSummaryRequest, renderAssistantTaskSummary, conversationWorkspaceValueDigest, markdownReportSchema, toolResultImageSchema } from "@assistant/core/conversation";
import type {
  ApprovalDecisionResult,
  CancelRunInput,
  CanonicalConversationMessage,
  CanonicalConversationPart,
  CommitPromptInput,
  ConversationApprovalSummary,
  ConversationWorkspacePayload,
  ApprovalStateEvent,
  ConversationRunSummary,
  NativeHumanObservation,
  HarnessSessionRecord,
  ConversationWorkspaceMetadata,
  ExecutorStore,
  FinishRunInput,
  MemoryControlRequest,
  MemoryControlResult,
  MemoryProviderStatus,
  DecideApprovalInput,
} from "@assistant/core/conversation";
import { localAssistantRoleBindings, managedAssistantRoleBindings, type AssistantRoleBindings } from "@assistant/core/harness-fleet";
import { approvalSummaries, approvalSummary, decideApprovalRegister, openApproval, savedApprovalDecision } from "@assistant/core/conversation";
import { computerApprovalAction, unavailableComputerCapture, UNAVAILABLE_COMPUTER_CAPTURE } from "./hermesComputerUsePresentation.js";
import { ModelRouteUnavailableError } from "./settings/applyModelRoute.js";
import { observeTurn } from "./settings/routeState.js";
import { voiceCallEndId, voiceCallEndText, voiceCallOf } from "@assistant/beautiful-ui/site/voiceCalls";

export interface ConversationStreamProjection {
  conversationId: string;
  runId: string;
  messageId: string;
  streamSequence: number;
  kind: "text" | "reasoning" | "tool" | "source" | "permission" | "status";
  text?: string;
  part?: CanonicalConversationPart;
  payload?: unknown;
}

export function conversationStreamDelta(
  event: ConversationStreamProjection,
  emittedAt: string,
): Extract<ConversationWorkspacePayload, { kind: "stream_delta" }> {
  return {
    kind: "stream_delta",
    conversationId: event.conversationId,
    runId: event.runId,
    messageId: event.messageId,
    streamSequence: event.streamSequence,
    deltaKind: event.part?.kind === "source" ? "source"
      : event.kind === "permission" ? "tool" : event.kind,
    text: event.text ? boundedText(event.text, 16 * 1024) : null,
    part: event.part ?? null,
    emittedAt,
  };
}

/** A register as the executor writes it; the log adds who wrote it. */
export type ReplicatedApprovalState = Omit<ApprovalStateEvent, "kind" | "executorDeviceId" | "executorEpoch" | "revision">;
type ReplicatedRun = Pick<ConversationRunSummary, "conversationId" | "runId" | "userMessageId">;

const NOT_RUN_MESSAGES = {
  not_run_diverged: "This message was not sent because the chat moved on first. Ask again.",
  history_unavailable: "This chat's synced history is not ready. Retry this message.",
} as const;

/** A reply as saved results and speech read it. */
export interface SavedReply {
  role: "user" | "assistant" | "system";
  status: "queued" | "streaming" | "final" | "cancelled" | "error";
  text: string;
  parts: CanonicalConversationPart[];
}

/** A settled reply as the executor writes it into the thread. */
export interface SettledReply {
  messageId: string;
  status: "final" | "cancelled" | "error";
  text: string;
  parts: CanonicalConversationPart[];
  finishReason: CanonicalConversationMessage["finishReason"];
  /** Where the reply ran, when a model config resolved. */
  route?: string;
  /** Real token speed and timing for this turn, when reported by Hermes. */
  metrics?: ReplyMetrics;
}

type FinalizeInput = FinishRunInput & Pick<SettledReply, "text" | "parts" | "finishReason" | "metrics">;

function sanitizeReplyMetrics(metrics: import("@assistant/adapters/browser").ReplyMetrics | undefined): ReplyMetrics | undefined {
  if (!metrics) return undefined;
  const result: ReplyMetrics = {};
  if (typeof metrics.tokensPerSecond === "number" && Number.isFinite(metrics.tokensPerSecond)
      && metrics.tokensPerSecond >= 0 && metrics.tokensPerSecond <= 1_000_000) {
    result.tokensPerSecond = metrics.tokensPerSecond;
  }
  for (const key of ["outputTokens", "inputTokens", "durationMs"] as const) {
    const value = metrics[key];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER) {
      result[key] = Math.floor(value);
    }
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

/** A request something on this computer holds open outside a harness prompt, until the owner answers. */
export interface HeldApproval {
  permissionRequestId: string;
  title: string;
  description: string;
  command: string | null;
  allowSession: boolean;
  allowAlways: boolean;
}

/** Passes the answer to whatever on this computer holds the request. */
type HostApprovalAnswer = (permissionRequestId: string, allow: boolean) => Promise<void>;

/** How often a working teammate's Hermes gateway is asked whether it waits on the owner. */
const TEAMMATE_APPROVAL_INTERVAL_MS = 2_000;

export interface ConversationHostServiceOptions {
  replicatedExecution?: {
    /** The approval registers of one thread, or of every thread. */
    approvalRegisters?(conversationId?: string): Promise<ApprovalStateEvent[]>;
    /** The executor writes an approval's state into its own log. */
    recordApproval?(approval: ReplicatedApprovalState, executorEpoch: string): Promise<void>;
    /** Writes `cancelled` for this executor's still-pending approvals of a run, or of every run not in `live`. */
    closeApprovals?(conversationId: string | null, runId: string | null, executorEpoch: string, live?: ReadonlySet<string>): Promise<void>;
    /** A message the agent sent on its own, not as the answer to a turn, becomes a system turn. */
    recordCompletion?(conversationId: string, messageId: string, text: string, resultReports: MarkdownReport[]): Promise<void>;
    /** The logged transcript of a thread; null while this device holds no log for it. */
    transcript?(conversationId: string): Promise<ReplicatedTranscript | null>;
    /** Write a prompt typed or spoken on this device into the log; the executor admits it from there. `callId` marks it as said in a voice call. */
    submitLocalTurn(conversationId: string, text: string, callId?: string): Promise<{ nodeId: string; runId: string }>;
    /** Takes messages out of the thread on every device. */
    removeMessages(conversationId: string, messageIds: readonly string[]): Promise<void>;
    /** Durable replica state, read before the harness is contacted. */
    readRunAdmission(run: ReplicatedRun): Promise<RunAdmissionDecision>;
    /** Reserve against the resolved session immediately before prompting it. */
    reserveSessionRun(run: ReplicatedRun, executorEpoch: string, adapterId: string, sessionId: string): Promise<RunReservation>;
    recordDiverged(run: ReplicatedRun, executorEpoch: string): Promise<void>;
    /** The executor records that it took a turn, so it is no longer waiting for one. */
    recordAdmitted?(run: ReplicatedRun, executorEpoch: string): Promise<void>;
    /** A state between admission and settlement, so every device sees it. */
    recordRunState?(run: ReplicatedRun, state: "running" | "cancelling" | "cancelled" | "interrupted", executorEpoch: string, errorCode: string | null): Promise<void>;
    /** A Hermes worker session becomes a task thread, and reports back into its parent when it settles. */
    recordTask?(event: { phase: "started"; taskId: string; parentThreadId: string; brief: string; turnBrief?: string; userMessageId: string; runId: string; executorEpoch: string;
        /** The source run's user turn; recorded only when the parent thread holds it. */
        parentTurnId?: string; profileId?: string }
      | { phase: "finished"; taskId: string; parentThreadId: string; brief: string; state: "complete" | "error" | "cancelled" | "interrupted"; summary: string }): Promise<void>;
    /** The executor writes a settled run's reply and state into its own log. */
    recordSettled?(result: { run: Pick<ConversationRunSummary, "conversationId" | "runId" | "userMessageId" | "state" | "errorCode">; reply: SettledReply }, executorEpoch: string): Promise<void>;
    /** The threads of this computer's log, as every device reads them. */
    readLog?(agent: LogWorkspaceAgent): Promise<LogConversation[]>;
    /** Replicated turns naming this host that are not admitted yet, in order. */
    pendingTurns?(executorEpoch: string): Promise<readonly CommitPromptInput[]>;
    /** Notified after a durable replica change. */
    subscribe?(listener: () => void): () => void;
    /** The named Hermes profile an agent's thread runs in; undefined for the Assistant and ordinary threads. */
    agentProfile?(conversationId: string): Promise<string | undefined>;
    agentShowsThinking?(profileId: string): Promise<boolean>;
  };
  repository: ExecutorStore;
  harness: HarnessAdapter;
  hostDeviceId: string;
  adapterId?: string;
  harnessKind?: "hermes" | "openclaw";
  maxConcurrentConversations?: number;
  /** Host-selected folder for a new Hermes session; existing sessions retain their saved cwd. */
  workspaceForConversation?: (conversationId: string) => Promise<string | undefined>;
  onStream?: (event: ConversationStreamProjection) => void | Promise<void>;
  onScreenFrame?: (frame: {
    conversationId: string;
    runId: string;
    captureId: string;
    dataUrl: string;
  }) => void | Promise<void>;
  onCommitted?: (conversationId: string) => void | Promise<void>;
  onHarnessSessionEvidence?: (evidence: {
    conversationId: string;
    harnessSessionDigest: string;
    resolution: "created" | "loaded";
  }) => void | Promise<void>;
  /** Read-only presentation attribution, emitted only after durable task admission. */
  onBackgroundProfile?: (activity: { conversationId: string; sourceConversationId: string; profileId: string }) => void;
  onError?: (error: Error, run?: ConversationRunSummary) => void;
  /** A run the harness started is over, whether it finished, failed or was stopped. */
  onRunSettled?: (run: ConversationRunSummary) => void;
  /** Resolve the profile's model config before the prompt. The label is stored on the reply. */
  prepareRoute?(conversationId: string): Promise<string | null>;
  /** The saved choices `prepareRoute` reads. A route prepared ahead is dropped when they differ. */
  routeInputs?(conversationId: string): Promise<string>;
  /** The route a run will use, as soon as it is chosen and before the first token. */
  onRunRoute?: (run: ConversationRunSummary, route: string) => void;
  /** Reattach persisted harness sessions asynchronously so startup does not block conversation load/sync. */
  deferSessionReattachment?: boolean;
}

/** Free memory and loaded models can change, so a turn prepared ahead is good only this long. */
const PREPARED_TURN_MS = 30_000;

interface PreparedTurn {
  /** False while an earlier run of the conversation is still going. */
  started: boolean;
  readyAtMs?: number;
  work: Promise<{ route: string | null; sessionId: string; inputs?: string } | undefined>;
}

export class ConversationHostService {
  private readonly replicatedExecution?: ConversationHostServiceOptions["replicatedExecution"];
  private readonly repository: ExecutorStore;
  private readonly harness: HarnessAdapter;
  private readonly hostDeviceId: string;
  private readonly adapterId: string;
  private readonly harnessKind: "hermes" | "openclaw";
  private readonly semaphore: Semaphore;
  private readonly workspaceForConversation?: ConversationHostServiceOptions["workspaceForConversation"];
  private readonly onStream?: ConversationHostServiceOptions["onStream"];
  private readonly onScreenFrame?: ConversationHostServiceOptions["onScreenFrame"];
  private readonly onCommitted?: ConversationHostServiceOptions["onCommitted"];
  private readonly onHarnessSessionEvidence?:
    ConversationHostServiceOptions["onHarnessSessionEvidence"];
  private readonly onError?: ConversationHostServiceOptions["onError"];
  private readonly onRunSettled?: ConversationHostServiceOptions["onRunSettled"];
  private readonly onRunRoute?: ConversationHostServiceOptions["onRunRoute"];
  private readonly prepareRoute?: ConversationHostServiceOptions["prepareRoute"];
  private readonly routeInputs?: ConversationHostServiceOptions["routeInputs"];
  private readonly preparedTurns = new Map<string, PreparedTurn>();
  private readonly deferSessionReattachment: boolean;
  private readonly routes = new Map<string, string>();
  private readonly onBackgroundProfile?: ConversationHostServiceOptions["onBackgroundProfile"];
  private readonly conversationQueues = new Map<string, Promise<void>>();
  /** Decisions on one approval are applied one at a time, so the first one wins. */
  private readonly approvalQueues = new Map<string, Promise<unknown>>();
  /** Open registers of requests the harness prompt does not own, by request, with who holds them. */
  private readonly heldApprovals = new Map<string, { source: string; conversationId: string; answer?: HostApprovalAnswer }>();
  private heldApprovalQueue: Promise<void> = Promise.resolve();
  private teammateApprovalObservation?: ReturnType<typeof setTimeout>;
  private admissions: Promise<void> = Promise.resolve();
  private unsubscribeReplica?: () => void;
  private readonly activeControllers = new Map<string, AbortController>();
  private readonly pendingRunAborts = new Map<string, HarnessNativeHumanOutcomeError | undefined>();
  private metadata?: ConversationWorkspaceMetadata;
  private disposed = false;
  private appMaintenance = false;
  private admittingPrompts = 0;
  private unsubscribeCompletions?: () => void;
  private completionQueue: Promise<void> = Promise.resolve();
  private unsubscribeBackground?: () => void;
  private unsubscribeNotices?: () => void;
  /** Recently settled replies, so a memory review that reports late can still mark its turn. */
  private readonly settledReplies = new Map<string, { run: Pick<ConversationRunSummary, "conversationId" | "runId" | "userMessageId" | "state" | "errorCode">; reply: SettledReply }>();
  private botHistoryObservation?: ReturnType<typeof setTimeout>;
  /**
   * Startup catch-up of worker results that settled while the app was closed. A turn of the main
   * conversation waits for it, so those results land before the next question, not after it.
   */
  private startupBotHistory: Promise<void> = Promise.resolve();
  private finishStartupBotHistory: () => void = () => undefined;
  /** Replies still being written, by message id. */
  private readonly liveReplies = new Map<string, { conversationId: string; runId: string; text: string; parts: CanonicalConversationPart[] }>();

  /** A reply being written, else the one in the thread's log. */
  async savedReply(conversationId: string, messageId: string): Promise<SavedReply | undefined> {
    const live = this.liveReplies.get(messageId);
    const background = [...this.backgroundRuns.values()]
      .find(value => value.run.assistantMessageId === messageId && value.run.conversationId === conversationId);
    const writing = live?.conversationId === conversationId && (this.activeControllers.has(live.runId) || Boolean(background));
    if (writing || background) {
      return { role: "assistant", status: "streaming", text: writing ? live!.text : "", parts: background?.parts ?? live!.parts };
    }
    const transcript = await this.replicatedExecution?.transcript?.(conversationId);
    const message = transcript && transcriptMessages(transcript.items).find(value => value.messageId === messageId);
    return message ? { role: message.role, status: message.status, text: message.text, parts: message.parts as CanonicalConversationPart[] } : undefined;
  }

  /** Saved, or deleted by someone: either way it is not written again. */
  private async recorded(conversationId: string, messageId: string): Promise<boolean> {
    if (await this.savedReply(conversationId, messageId)) return true;
    const transcript = await this.replicatedExecution?.transcript?.(conversationId);
    return transcript?.removedMessageIds?.includes(messageId) ?? false;
  }

  private readonly backgroundRuns = new Map<string, { run: ConversationRunSummary; parts: CanonicalConversationPart[]; text: string; sequence: number; sessionId: string; recovered?: boolean;
    /** The profile whose own Bot Chat runs this work, when Hermes Bot Mode handed it over. */
    teammate?: string }>();

  constructor(options: ConversationHostServiceOptions) {
    this.repository = options.repository;
    this.replicatedExecution = options.replicatedExecution;
    this.harness = options.harness;
    this.hostDeviceId = options.hostDeviceId;
    this.adapterId = options.adapterId ?? options.harness.metadata.id;
    this.harnessKind = options.harnessKind
      ?? (options.harness.metadata.id.toLowerCase().includes("openclaw") ? "openclaw" : "hermes");
    this.semaphore = new Semaphore(options.maxConcurrentConversations ?? 2);
    this.workspaceForConversation = options.workspaceForConversation;
    this.onStream = options.onStream;
    this.onScreenFrame = options.onScreenFrame;
    this.onCommitted = options.onCommitted;
    this.onHarnessSessionEvidence = options.onHarnessSessionEvidence;
    this.onError = options.onError;
    this.onRunSettled = options.onRunSettled;
    this.onRunRoute = options.onRunRoute;
    this.prepareRoute = options.prepareRoute;
    this.routeInputs = options.routeInputs;
    this.deferSessionReattachment = options.deferSessionReattachment === true;
    this.onBackgroundProfile = options.onBackgroundProfile;
  }

  hasPendingRuns(): boolean {
    return this.admittingPrompts > 0 || this.conversationQueues.size > 0 || this.activeControllers.size > 0 || this.backgroundRuns.size > 0;
  }

  beginAppMaintenance(): void {
    if (this.appMaintenance || this.hasPendingRuns()) throw new Error("The host is working. Finish that work before restarting.");
    this.appMaintenance = true;
  }

  endAppMaintenance(): void { this.appMaintenance = false; }

  async initialize(): Promise<ConversationWorkspaceMetadata> {
    if (this.disposed) throw new Error("Conversation host service is disposed.");
    this.metadata = await this.repository.initialize(this.hostDeviceId);
    if (this.harness.subscribeBackgroundTurns && !this.unsubscribeBackground) {
      this.unsubscribeBackground = await this.harness.subscribeBackgroundTurns(turn => {
        this.completionQueue = this.completionQueue.then(() => this.acceptBackgroundTurn(turn))
          .catch(async () => {
            // An unadmitted offer must not reserve a worker forever when its
            // origin or durable projection cannot be established.
            if (turn.phase === "offered") await this.harness.cancel(turn.requestId).catch(() => undefined);
            this.onError?.(safeHostServiceError());
          });
        return this.completionQueue;
      });
    }
    if (this.harness.subscribeTurnNotices && !this.unsubscribeNotices) {
      this.unsubscribeNotices = await this.harness.subscribeTurnNotices(notice => {
        this.completionQueue = this.completionQueue.then(() => this.acceptTurnNotice(notice))
          .catch(() => { this.onError?.(safeHostServiceError()); });
        return this.completionQueue;
      });
    }
    if (this.harness.subscribeCompletions && !this.unsubscribeCompletions) {
      this.unsubscribeCompletions = await this.harness.subscribeCompletions(completion => {
        this.completionQueue = this.completionQueue.then(() => this.acceptHarnessCompletion(completion))
          .catch(() => { this.onError?.(safeHostServiceError()); });
        return this.completionQueue;
      });
      this.startupBotHistory = new Promise(resolve => { this.finishStartupBotHistory = resolve; });
      const reattach = this.reattachPersistedSessions();
      if (!this.deferSessionReattachment) {
        await reattach;
      } else {
        void reattach;
      }
    }
    const recoverable = await this.repository.listRecoverableRuns();
    const candidateObservations = this.harness.observeHumanTurn
      ? (await this.repository.listNativeHumanObservations()).filter(entry => entry.owner.adapterId === this.adapterId)
      : [];
    const nativeStatus = candidateObservations.length > 0
      ? await this.harness.companionStatus?.().catch(() => undefined)
      : undefined;
    const observations = nativeStatus?.status === "ok" && nativeStatus.capability?.nativeConversation === 1
      ? candidateObservations
      : [];
    const observedIds = new Set(observations.map(entry => entry.run.runId));
    for (const observation of observations) this.enqueueRun(observation.run, "", observation.owner);
    for (const run of recoverable.filter((candidate) => (candidate.state !== "queued" || candidate.runId.startsWith("bot:")) && !observedIds.has(candidate.runId))) {
      await this.finalizeRun({
        conversationId: run.conversationId,
        runId: run.runId,
        text: "",
        parts: [],
        finishReason: "error",
        state: "interrupted",
        completedAtMs: Date.now(),
        errorCode: "host_restart",
        errorMessage: "The host restarted while this run was active. It was not replayed.",
      });
    }
    for (const run of recoverable.filter((candidate) => candidate.state === "queued" && !candidate.runId.startsWith("bot:"))) {
      const prompt = await this.promptTextForRun(run);
      this.enqueueRun(run, prompt);
    }
    // An approval asked before a restart cannot be answered by the run that is gone.
    try {
      await this.replicatedExecution?.closeApprovals?.(null, null, this.metadata.hostEpoch,
        new Set(observations.map(entry => entry.run.runId)));
    } catch { this.onError?.(safeHostServiceError()); }
    this.unsubscribeReplica ??= this.replicatedExecution?.subscribe?.(() => { void this.admitReplicatedTurns(); });
    void this.admitReplicatedTurns();
    return structuredClone(this.metadata);
  }

  get workspaceMetadata(): ConversationWorkspaceMetadata | undefined {
    return this.metadata ? structuredClone(this.metadata) : undefined;
  }

  private async reattachPersistedSessions(): Promise<void> {
    try {
      const sessions = await this.existingHarnessSessions();
      if (!sessions.length || this.disposed) return;
      await this.harness.start();
      for (const session of sessions) {
        if (this.disposed) return;
        try {
          const profile = await this.replicatedExecution?.agentProfile?.(session.conversationId);
          if (profile) {
            if (/^profile\/([^/]+)\//u.exec(session.harnessSessionId)?.[1] === profile) {
              const loaded = await this.harness.loadSession(session.harnessSessionId, { cwd: session.cwd });
              if (!this.disposed && (loaded.sessionId !== session.harnessSessionId || session.state !== "active"
                  || (profile === DEFAULT_AGENT_ID && session.botHistoryAfterSeq === undefined))) {
                await this.saveBinding({
                  conversationId: session.conversationId,
                  adapterId: this.adapterId,
                  harnessKind: this.harnessKind,
                  harnessSessionId: loaded.sessionId,
                  cwd: session.cwd,
                  state: "active",
                  updatedAtMs: Date.now(),
                });
              }
            }
            if (profile === DEFAULT_AGENT_ID) {
              const current = await this.repository.getHarnessSession(session.conversationId, this.adapterId);
              if (current) await this.queueBotHistoryProjection(session.conversationId, current.harnessSessionId);
              this.finishStartupBotHistory();
            }
          } else if (this.assistantIdentity(session.conversationId) && this.harness.resolveCompanionSession) {
            const current = await this.ensureHarnessSession(session.conversationId);
            await this.queueBotHistoryProjection(session.conversationId, current);
            this.finishStartupBotHistory();
          } else {
            await this.harness.loadSession(session.harnessSessionId, { cwd: session.cwd });
          }
        } catch {
          if (!this.disposed) this.onError?.(safeHostServiceError());
        }
      }
    } catch {
      if (!this.disposed) this.onError?.(safeHostServiceError());
    } finally {
      this.finishStartupBotHistory();
    }
  }

  /**
   * Hermes' newest Bot Chat admission for a companion session: the watermark a new binding
   * records, so worker results admitted before this conversation bound the session stay out.
   */
  private async historyWatermark(sessionId: string): Promise<number | undefined> {
    if (!this.harness.readBotChatHistory || !sessionId.startsWith(`profile/${DEFAULT_AGENT_ID}/`)) return undefined;
    const head = await this.harness.readBotChatHistory(sessionId, Number.MAX_SAFE_INTEGER).catch(() => undefined);
    return head?.headSeq;
  }

  /** Saves a binding, keeping its watermark while the session is unchanged and recording one otherwise. */
  private async saveBinding(input: Parameters<ExecutorStore["saveHarnessSession"]>[0]): Promise<HarnessSessionRecord> {
    const stored = await this.repository.getHarnessSession(input.conversationId, this.adapterId);
    const kept = stored?.harnessSessionId === input.harnessSessionId ? stored.botHistoryAfterSeq : undefined;
    const botHistoryAfterSeq = kept ?? await this.historyWatermark(input.harnessSessionId);
    return this.repository.saveHarnessSession({ ...input, ...(botHistoryAfterSeq === undefined ? {} : { botHistoryAfterSeq }) });
  }

  async getAssistantRoleBindings(): Promise<{ status: CompanionStatus; bindings?: AssistantRoleBindings }> {
    this.requireReady();
    const status = await this.harness.companionStatus?.() ?? { status: "unsupported" as const };
    const bindings = status.status === "ok" && typeof status.enabled === "boolean" && status.companionModel && status.workerModel
      ? status.models ? managedAssistantRoleBindings(this.hostDeviceId, status.enabled, status.models)
        : localAssistantRoleBindings(this.hostDeviceId, status as CompanionConfiguration) : undefined;
    return { status, ...(bindings ? { bindings } : {}) };
  }

  async getMemoryStatus(conversationId: string): Promise<MemoryProviderStatus> {
    this.requireReady();
    const logicalAssistantId = this.requireAssistantIdentity(conversationId);
    if (!this.harness.memoryStatus) {
      throw new Error("The selected agent runtime does not expose memory status.");
    }
    const status = await this.harness.memoryStatus();
    await this.repository.saveMemoryProviderStatus({ logicalAssistantId, status });
    return status;
  }

  async controlMemory(
    conversationId: string,
    request: MemoryControlRequest,
  ): Promise<MemoryControlResult> {
    this.requireReady();
    const logicalAssistantId = this.requireAssistantIdentity(conversationId);
    if (!this.harness.controlMemory) {
      throw new Error("The selected agent runtime does not expose memory controls.");
    }
    const result = await this.harness.controlMemory(request);
    await this.repository.saveMemoryProviderStatus({
      logicalAssistantId,
      status: result.status,
    });
    return result;
  }

  async readPersona(conversationId: string): Promise<PersonaControlResult> {
    this.requireReady();
    this.requireAssistantIdentity(conversationId);
    if (!this.harness.readPersona) throw new Error("The selected runtime does not expose persona controls.");
    return this.harness.readPersona();
  }

  async replacePersona(conversationId: string, request: { content: string; expectedRevision: string }): Promise<PersonaControlResult> {
    this.requireReady();
    this.requireAssistantIdentity(conversationId);
    if (!this.harness.replacePersona) throw new Error("The selected runtime does not expose persona controls.");
    return this.harness.replacePersona(request);
  }

  /**
   * A prompt typed or spoken on this device. It is written into the replicated
   * thread like any other turn and admitted from the log: the log is the only
   * input to execution.
   */
  async submitLocalTurn(conversationId: string, text: string, callId?: string): Promise<{ nodeId: string; runId: string }> {
    this.requireReady();
    if (this.appMaintenance) throw new Error("The host is restarting. Reconnect before sending another message.");
    const execution = this.replicatedExecution;
    if (!execution) throw new Error("This device cannot write history until it is enrolled again.");
    return execution.submitLocalTurn(conversationId, text, callId);
  }

  /** The row a finished voice call leaves in its conversation. */
  async recordVoiceCallEnd(conversationId: string, callId: string, durationMs: number): Promise<void> {
    const execution = this.replicatedExecution;
    if (!execution?.recordCompletion) throw new Error("This device cannot write history until it is enrolled again.");
    await execution.recordCompletion(conversationId, voiceCallEndId(callId), voiceCallEndText(durationMs), []);
    await this.notifyCommitted(conversationId);
  }

  /** Ends the calls this host was running when it last stopped, at the last thing said. `liveCallId` is still running. */
  async recordUnfinishedVoiceCalls(conversationId: string, liveCallId?: string): Promise<void> {
    const transcript = await this.replicatedExecution?.transcript?.(conversationId);
    if (!transcript) return;
    const ended = new Set(transcript.removedMessageIds);
    const calls = new Map<string, { hosted: boolean; from: number; to: number }>();
    for (const message of transcriptMessages(transcript.items)) {
      const call = voiceCallOf(message.messageId);
      if (!call) continue;
      if (call.end) { ended.add(message.messageId); continue; }
      const at = Date.parse(message.createdAt);
      const seen = calls.get(call.callId) ?? { hosted: false, from: at, to: at };
      // The host of a call writes down what the caller said.
      calls.set(call.callId, { hosted: seen.hosted || (message.role === "user" && message.authorDeviceId === this.hostDeviceId),
        from: Math.min(seen.from, at), to: Math.max(seen.to, at) });
    }
    for (const [callId, { hosted, from, to }] of calls)
      if (hosted && callId !== liveCallId && !ended.has(voiceCallEndId(callId))) await this.recordVoiceCallEnd(conversationId, callId, to - from);
  }

  async removeMessages(conversationId: string, messageIds: readonly string[]): Promise<void> {
    if (!this.replicatedExecution) throw new Error("This device cannot write history until it is enrolled again.");
    await this.replicatedExecution.removeMessages(conversationId, messageIds);
  }

  /**
   * Admit replicated turns waiting for this host. Called after a replica change
   * or a finished run; there is no timer.
   */
  admitReplicatedTurns(conversationId?: string): Promise<void> {
    this.admissions = this.admissions
      .then(() => this.admitPendingTurns(conversationId))
      .catch(() => { this.onError?.(safeHostServiceError()); });
    return this.admissions;
  }

  private async admitPendingTurns(conversationId?: string): Promise<void> {
    const execution = this.replicatedExecution;
    if (!execution?.pendingTurns || !this.metadata || this.disposed || this.appMaintenance) return;
    const epoch = this.metadata.hostEpoch;
    const pending = (await execution.pendingTurns(epoch))
      .filter(input => !conversationId || input.conversationId === conversationId);
    if (!pending.length) return;
    // One run per conversation: later turns wait for the one before them.
    const busy = new Set((await this.repository.listRecoverableRuns()).map(run => run.conversationId));
    for (const input of pending) {
      if (busy.has(input.conversationId)) continue;
      try {
        const decision = await execution.readRunAdmission(input);
        if (decision === "not_run_diverged") {
          await execution.recordDiverged(input, epoch);
          continue;
        }
        busy.add(input.conversationId);
        if (decision !== "ready" || this.appMaintenance) continue;
        this.admittingPrompts += 1;
        try { await this.commitAndEnqueue(input); } finally { this.admittingPrompts -= 1; }
      } catch {
        busy.add(input.conversationId);
        this.onError?.(safeHostServiceError());
      }
    }
  }

  private async recordRunState(run: ReplicatedRun, state: "running" | "cancelling" | "cancelled" | "interrupted",
    errorCode: string | null = null): Promise<void> {
    try { await this.replicatedExecution?.recordRunState?.(run, state, this.requireReady().hostEpoch, errorCode); }
    catch { this.onError?.(safeHostServiceError()); }
  }

  /** Settle a run, then write its reply and state into this computer's log. */
  private async finalizeRun(input: FinalizeInput) {
    const { text, parts, finishReason, metrics, ...outcome } = input;
    const result = await this.repository.finishRun(outcome);
    if (result.duplicate || !this.metadata) return result;
    const { run, cancellationWins } = result;
    const route = this.routes.get(run.runId);
    this.routes.delete(run.runId);
    const failure = run.state === "error" || run.state === "interrupted"
      ? outcome.errorMessage ?? SAFE_HARNESS_ERROR_MESSAGE : undefined;
    let publishedParts = parts;
    if (cancellationWins) {
      // Suppress late prose and retain receipts for tools that completed.
      publishedParts = parts.filter(part => part.kind === "tool" && ["succeeded", "failed", "cancelled"].includes(part.toolStatus))
        .map((part, ordinal) => ({ ...part, ordinal }));
    } else if (failure) {
      publishedParts = parts.slice(0, 511);
      publishedParts.push({ kind: "error", partId: globalThis.crypto.randomUUID(), messageId: run.assistantMessageId,
        ordinal: publishedParts.length, status: "error", code: outcome.errorCode ?? "harness_error", message: failure,
        retryable: finishReason === "error",
      });
    }
    const reply: SettledReply = {
      messageId: run.assistantMessageId,
      status: run.state === "complete" ? "final" : run.state === "cancelled" ? "cancelled" : "error",
      ...(route ? { route } : {}),
      ...(metrics && !cancellationWins ? { metrics } : {}),
      text: cancellationWins ? "" : text,
      parts: publishedParts,
      finishReason: cancellationWins ? "cancelled" : finishReason,
    };
    try {
      // An approval nobody answered ends with the run that asked for it.
      await this.replicatedExecution?.closeApprovals?.(run.conversationId, run.runId, this.metadata.hostEpoch);
    } catch { this.onError?.(safeHostServiceError()); }
    try {
      await this.replicatedExecution?.recordSettled?.({ run, reply }, this.metadata.hostEpoch);
      this.settledReplies.set(run.runId, { run, reply });
      if (this.settledReplies.size > 32) this.settledReplies.delete(this.settledReplies.keys().next().value!);
    } catch { this.onError?.(safeHostServiceError()); }
    return result;
  }

  /**
   * Mark a reply with Hermes' compaction or memory-review note. A reply still being written takes it
   * with its other parts; a settled one is written again with the note, and the later settlement wins.
   */
  private async acceptTurnNotice(notice: HarnessTurnNotice): Promise<void> {
    const label = turnNoticeLabel(notice);
    const settled = this.settledReplies.get(notice.requestId);
    if (settled) {
      if (!this.metadata || settled.reply.parts.length >= 512) return;
      const reply = { ...settled.reply, parts: [...settled.reply.parts, noticePart(settled.reply.messageId, settled.reply.parts.length, label)] };
      this.settledReplies.set(notice.requestId, { run: settled.run, reply });
      await this.replicatedExecution?.recordSettled?.({ run: settled.run, reply }, this.metadata.hostEpoch);
      return;
    }
    const live = [...this.liveReplies.entries()].find(([, value]) => value.runId === notice.requestId);
    if (live && live[1].parts.length < 512) live[1].parts.push(noticePart(live[0], live[1].parts.length, label));
  }

  private async commitAndEnqueue(input: CommitPromptInput): Promise<void> {
    const result = await this.repository.admitRun({
      conversationId: input.conversationId, runId: input.runId, userMessageId: input.userMessageId,
      assistantMessageId: input.assistantMessageId, requestedByDeviceId: input.senderDeviceId,
      harnessKind: input.harnessKind, createdAtMs: input.createdAtMs,
    });
    if (!result.duplicate) {
      try { await this.replicatedExecution?.recordAdmitted?.(result.run, this.requireReady().hostEpoch); }
      catch { this.onError?.(safeHostServiceError()); }
    }
    await this.notifyCommitted(input.conversationId, result.run);
    if (!result.duplicate) this.enqueueRun(result.run, input.text);
  }

  async cancelRun(input: CancelRunInput): Promise<{ duplicate: boolean; run: ConversationRunSummary }> {
    this.requireReady();
    const result = await this.repository.cancelRun(input);
    if (!result.duplicate && (result.run.state === "cancelling" || result.run.state === "cancelled")) {
      await this.recordRunState(result.run, result.run.state);
    }
    await this.notifyCommitted(input.conversationId);
    return result;
  }

  async abortRunAfterCancellationAck(conversationId: string, runId: string): Promise<void> {
    this.requireReady();
    const recoverable = await this.repository.listRecoverableRuns();
    if (!recoverable.some((run) =>
      run.conversationId === conversationId
      && run.runId === runId
      && run.state === "cancelling")) {
      return;
    }
    // The durable command records stop intent. Keep the original owner and
    // observation attached until the harness acknowledges its actual stop.
    // A rejected/unknown stop must remain visible to the caller, never become
    // a local AbortError that falsely finalizes the run as cancelled.
    const original = (await this.repository.listNativeHumanObservations()).find(entry => entry.run.runId === runId && entry.run.conversationId === conversationId && entry.owner.adapterId === this.adapterId);
    const binding = original?.owner ?? await this.repository.getHarnessSession(conversationId, this.adapterId);
    const receipt = await this.harness.cancel(runId, binding
      ? { conversationId, sessionId: binding.harnessSessionId } : undefined);
    const reason = receipt?.nativeHumanOutcome ? new HarnessNativeHumanOutcomeError("cancelled") : undefined;
    const controller = this.activeControllers.get(runId);
    if (controller) {
      controller.abort(reason);
    } else if (receipt?.nativeHumanOutcome && original && ["host_restart", "native_human_outcome"].includes(original.run.errorCode ?? "")) {
      // The observer already disconnected. Project the confirmed original receipt;
      // neither restart execution nor create a new observation just to stop it.
      const result = await this.finalizeRun({conversationId,runId,state:"cancelled",text:"",parts:[],finishReason:"cancelled",
        completedAtMs:Date.now(),nativeHumanOutcome:true,recoveredOwner:original.owner});
      if (!result.duplicate) await this.notifyCommitted(conversationId,original.run);
    } else if ((await this.repository.listRecoverableRuns()).some((run) =>
      run.conversationId === conversationId && run.runId === runId && run.state === "cancelling")) {
      this.pendingRunAborts.set(runId, reason);
    }
  }

  respondToPermission(requestId: string, decision: PermissionDecision): Promise<void> {
    this.requireReady();
    return this.harness.respondToPermission(requestId, decision);
  }

  async decideApproval(
    input: DecideApprovalInput,
    decision: PermissionDecision,
  ): Promise<ApprovalDecisionResult> {
    this.requireReady();
    const selected = decision.outcome === "selected" ? decision.optionId : undefined;
    if (selected !== input.decision
      && [selected, input.decision].some(choice => choice === "allow_session" || choice === "allow_always")) {
      throw new Error("The permission response does not match its recorded scope.");
    }
    return this.queueApproval(input.permissionRequestId, () => this.applyDecision(input, decision));
  }

  private async queueApproval<T>(permissionRequestId: string, change: () => Promise<T>): Promise<T> {
    const next = (this.approvalQueues.get(permissionRequestId) ?? Promise.resolve()).catch(() => undefined).then(change);
    this.approvalQueues.set(permissionRequestId, next);
    try {
      return await next;
    } finally {
      if (this.approvalQueues.get(permissionRequestId) === next) this.approvalQueues.delete(permissionRequestId);
    }
  }

  /**
   * Show the changes Avatar waits for the person to allow on every device, under the reply that
   * waits for them. The first answer counts, and one that is no longer waiting closes everywhere. With nothing running there is no thread to show them in, so only this computer's card asks.
   */
  async syncHostApprovals(pending: readonly HeldApproval[], answer: HostApprovalAnswer): Promise<void> {
    if (this.disposed || !this.metadata || !this.replicatedExecution?.recordApproval) return;
    if (!pending.length && ![...this.heldApprovals.values()].some(held => held.source === "host")) return;
    const running = pending.length
      ? (await this.repository.listRecoverableRuns()).filter(run => run.state === "running")
        .sort((left, right) => Number(Boolean(this.assistantIdentity(right.conversationId))) - Number(Boolean(this.assistantIdentity(left.conversationId))))
      : [];
    await this.syncHeldApprovals("host", pending.map(approval => ({ approval, run: running[0] })), answer);
  }

  /** Make the registers of one holder match what it still holds. */
  private syncHeldApprovals(source: string, held: readonly { approval: HeldApproval; run?: ConversationRunSummary }[],
    answer?: HostApprovalAnswer): Promise<void> {
    const sync = this.heldApprovalQueue.then(async () => {
      if (this.disposed) return;
      for (const { approval, run } of held) {
        if (!run || this.heldApprovals.has(approval.permissionRequestId)) continue;
        const { permissionRequestId, title, description, command, allowSession, allowAlways } = approval;
        const toolCallId = permissionRequestId;
        await this.writeApproval({ permissionRequestId, conversationId: run.conversationId, runId: run.runId, toolCallId,
          approvalSubjectDigest: await conversationWorkspaceValueDigest({ permissionRequestId, conversationId: run.conversationId,
            runId: run.runId, toolCallId, command, allowSession, allowAlways }),
          title: title.slice(0, 512), description: description.slice(0, 16_000), command, allowSession, allowAlways,
          requestedAtMs: Date.now(), status: "pending", decidedAtMs: null, decidedByDeviceId: null,
          decisionCommandId: null, decisionDigest: null });
        this.heldApprovals.set(permissionRequestId, { source, conversationId: run.conversationId, answer });
      }
      const open = new Set(held.map(({ approval }) => approval.permissionRequestId));
      for (const [permissionRequestId, known] of this.heldApprovals) {
        if (known.source !== source || open.has(permissionRequestId)) continue;
        // Answered elsewhere, expired or withdrawn. An answer being applied right now settles it first.
        await this.queueApproval(permissionRequestId, async () => {
          const register = await this.approvalRegister(known.conversationId, permissionRequestId);
          if (register && openApproval(register)) await this.writeApproval({ ...register, status: "expired" });
        });
        this.heldApprovals.delete(permissionRequestId);
      }
    });
    this.heldApprovalQueue = sync.catch(() => undefined);
    return sync;
  }

  /** Hermes holds a teammate's approval in the teammate's own gateway, which reports only finished work here. */
  private observeTeammateApprovals(): void {
    if (this.disposed || this.teammateApprovalObservation !== undefined || !this.harness.readTeammateApprovals) return;
    const working = () => [...this.backgroundRuns.entries()].flatMap(([deliveryId, owned]) =>
      owned.teammate ? [{ deliveryId, profileId: owned.teammate }] : []);
    if (!working().length && ![...this.heldApprovals.values()].some(held => held.source === "teammate")) return;
    this.teammateApprovalObservation = setTimeout(() => {
      void (async () => {
        const deliveries = working();
        const waiting = deliveries.length ? await this.harness.readTeammateApprovals!(deliveries) : [];
        await this.syncHeldApprovals("teammate", waiting.flatMap(({ deliveryId, ...approval }) => {
          const run = this.backgroundRuns.get(deliveryId)?.run;
          return run ? [{ approval, run }] : [];
        }));
        // A gateway that cannot answer now says nothing about what it holds, so the cards stay.
      })().catch(() => undefined).finally(() => {
        this.teammateApprovalObservation = undefined;
        this.observeTeammateApprovals();
      });
    }, TEAMMATE_APPROVAL_INTERVAL_MS);
  }

  private async applyDecision(input: DecideApprovalInput, decision: PermissionDecision): Promise<ApprovalDecisionResult> {
    const metadata = this.requireReady();
    const register = await this.approvalRegister(input.conversationId, input.permissionRequestId);
    const replay = register?.decisionCommandId === input.commandId;
    // Only an approval this executor still holds open can be decided.
    if (!register || register.executorDeviceId !== this.hostDeviceId
      || (!replay && (register.executorEpoch !== metadata.hostEpoch || register.status !== "pending"))) {
      throw new ConversationWorkspaceRepositoryError("conflict", "This approval is no longer available.");
    }
    // A redelivered command keeps the time it was first accepted at.
    const decidedAtMs = replay && register.decidedAtMs !== null ? register.decidedAtMs : input.decidedAtMs;
    const running = (await this.repository.listRecoverableRuns())
      .some(run => run.runId === register.runId && run.state === "running");
    const decided = decideApprovalRegister(register, { ...input, decidedAtMs }, running);
    const result = (state: ApprovalStateEvent): ApprovalDecisionResult => ({
      duplicate: replay, action: "approval.applied", conversationId: input.conversationId,
      permissionRequestId: input.permissionRequestId, approval: approvalSummary(state),
    });
    if (decided.status === "applied") return result(decided);
    if (!replay) await this.writeApproval(decided);
    const answer = this.heldApprovals.get(input.permissionRequestId)?.answer;
    if (answer) await answer(input.permissionRequestId, input.decision === "allow_once");
    else await this.harness.respondToPermission(input.permissionRequestId, decision);
    const applied: ApprovalStateEvent = { ...decided, status: "applied" };
    await this.writeApproval(applied);
    return result(applied);
  }

  private async approvalRegister(conversationId: string, permissionRequestId: string): Promise<ApprovalStateEvent | undefined> {
    return (await this.replicatedExecution?.approvalRegisters?.(conversationId))
      ?.find(register => register.permissionRequestId === permissionRequestId);
  }

  private async writeApproval(approval: ApprovalStateEvent | ReplicatedApprovalState): Promise<void> {
    const execution = this.replicatedExecution;
    if (!execution?.recordApproval) throw new Error("This device cannot write history until it is enrolled again.");
    const { kind: _kind, executorDeviceId: _device, executorEpoch: _epoch, revision: _revision, ...state } = approval as ApprovalStateEvent;
    await execution.recordApproval(state, this.requireReady().hostEpoch);
    await this.notifyCommitted(approval.conversationId);
  }

  /** The approvals this computer is executing, in the shape the UIs read. */
  async approvals(): Promise<ConversationApprovalSummary[]> {
    return approvalSummaries(await this.replicatedExecution?.approvalRegisters?.() ?? [], this.hostDeviceId);
  }

  /** The decision already made on an approval, so it can be delivered again. */
  async savedApprovalDecision(conversationId: string, permissionRequestId: string): Promise<DecideApprovalInput | undefined> {
    const register = await this.approvalRegister(conversationId, permissionRequestId);
    const saved = register && savedApprovalDecision(register);
    return saved && { ...saved, conversationId, permissionRequestId };
  }

  async waitForIdle(): Promise<void> {
    let admissions;
    do {
      admissions = this.admissions;
      await admissions;
      while (this.conversationQueues.size > 0) {
        await Promise.allSettled([...this.conversationQueues.values()]);
      }
    } while (admissions !== this.admissions);
    await this.completionQueue;
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubscribeReplica?.();
    this.unsubscribeReplica = undefined;
    this.unsubscribeCompletions?.();
    this.unsubscribeCompletions = undefined;
    this.unsubscribeBackground?.();
    this.unsubscribeBackground = undefined;
    this.unsubscribeNotices?.();
    this.unsubscribeNotices = undefined;
    clearTimeout(this.botHistoryObservation);
    clearTimeout(this.teammateApprovalObservation);
    for (const controller of this.activeControllers.values()) controller.abort();
    await this.waitForIdle();
    await this.harness.stop();
    this.liveReplies.clear();
  }

  private async existingHarnessSessions(): Promise<HarnessSessionRecord[]> {
    return (await this.repository.listHarnessSessions(this.adapterId)).filter(session => session.state === "active");
  }

  private async acceptHarnessCompletion(completion: HarnessCompletion): Promise<void> {
    if (this.disposed) return;
    this.requireReady();
    const candidates: HarnessSessionRecord[] = [];
    for (const session of await this.existingHarnessSessions()) {
      let owned = session.harnessSessionId === completion.sessionId;
      const identity = this.assistantIdentity(session.conversationId);
      if (!owned && identity) {
        const lineage = await this.repository.listHarnessLineage(identity);
        owned = lineage.some(entry => entry.conversationId === session.conversationId
          && entry.adapterId === this.adapterId && entry.harnessSessionId === completion.sessionId);
      }
      if (owned) candidates.push(session);
    }
    // A session without one exact recorded owner never crosses conversations.
    if (candidates.length !== 1) throw new Error("Hermes completion session has no unique conversation owner.");
    const session = candidates[0]!;
    if (completion.chatResult && (completion.chatResult.conversationId !== session.conversationId
        || !this.assistantIdentity(session.conversationId))) {
      throw new Error("Bot Chat completion has no matching main Assistant owner.");
    }
    if (completion.chatResult && this.harness.readBotChatHistory) {
      const botHistory = await this.projectBotChatHistory(session.conversationId, session.harnessSessionId)
        .catch(() => { this.onError?.(safeHostServiceError()); return undefined; });
      if (botHistory?.continuations.some(reply => reply.resultReports?.length
        ? isReportReplyText(completion.text, reply)
        : reply.text === completion.text.trim())) {
        await this.harness.acknowledgeCompletion?.(completion);
        return;
      }
    }
    const resultReports = await this.completionReports(completion, session.conversationId);
    const digest = await conversationWorkspaceValueDigest({ deliveryId: completion.deliveryId });
    const messageId = `hermes-completion:${digest}`;
    // The agent's message is a system turn in the log; a redelivery finds it there.
    const logged = await this.savedReply(session.conversationId, messageId);
    if (logged && logged.text !== (completion.text || " ")) throw new Error("Completion identity was reused with different content.");
    if (!logged && !await this.recorded(session.conversationId, messageId)) {
      const execution = this.replicatedExecution;
      if (!execution?.recordCompletion) throw new Error("This device cannot write history until it is enrolled again.");
      await execution.recordCompletion(session.conversationId, messageId, completion.text, resultReports);
      await this.notifyCommitted(session.conversationId);
    }
    await this.harness.acknowledgeCompletion?.(completion);
  }

  private async awaitStartupBotHistory(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([this.startupBotHistory,
      new Promise<void>(resolve => { timer = setTimeout(resolve, STARTUP_BOT_HISTORY_WAIT_MS); })]);
    clearTimeout(timer);
  }

  private queueBotHistoryProjection(parentThreadId: string, sessionId: string): Promise<void> {
    this.completionQueue = this.completionQueue
      .then(async () => { await this.projectBotChatHistory(parentThreadId, sessionId); })
      .catch(() => this.onError?.(safeHostServiceError()));
    return this.completionQueue;
  }

  private observePendingBotHistory(conversationId: string, sessionId: string): void {
    if (this.disposed || this.botHistoryObservation !== undefined) return;
    // This observes Hermes' local admissions, including when no chat viewer is attached.
    this.botHistoryObservation = setTimeout(() => {
      this.botHistoryObservation = undefined;
      if (!this.disposed) void this.queueBotHistoryProjection(conversationId, sessionId);
    }, 3_000);
  }

  private async projectBotChatHistory(parentThreadId: string, sessionId: string) {
    const execution = this.replicatedExecution;
    if (this.disposed || !sessionId.startsWith("profile/assistant-companion/")
        || !execution?.recordTask || !execution.recordSettled || !this.harness.readBotChatHistory) return;
    const owned = await this.repository.getHarnessSession(parentThreadId, this.adapterId);
    // Only admissions after this conversation bound the session are its own; a binding
    // without a watermark has not been qualified yet and projects nothing.
    if (owned?.harnessSessionId !== sessionId || owned.botHistoryAfterSeq === undefined) return;
    const snapshot = await this.harness.readBotChatHistory(sessionId, owned.botHistoryAfterSeq);
    if (!snapshot || this.disposed) return;
    if (snapshot.pending) this.observePendingBotHistory(parentThreadId, sessionId);
    const executorEpoch = this.requireReady().hostEpoch;
    // A worker another worker asked is a thread under the asking worker's thread.
    const workerThreads = new Map<string, string>();
    for (const worker of snapshot.workers) {
      if (this.disposed || !/^(?:[a-f0-9]{32}|[a-f0-9]{64})$/.test(worker.deliveryId)) continue;
      const askedBy = worker.parentDeliveryId ? workerThreads.get(worker.parentDeliveryId) : parentThreadId;
      if (!askedBy) continue;
      const digest = await conversationWorkspaceValueDigest({ deliveryId: worker.deliveryId });
      // A nested id only needs to differ from its siblings', so each level stays short.
      const taskId = digest.slice(0, worker.parentDeliveryId ? 12 : 48);
      const conversationId = taskThreadId(askedBy, taskId);
      if (conversationId.length > 128) continue;
      workerThreads.set(worker.deliveryId, conversationId);
      const runId = `bot:${worker.deliveryId}`;
      const userMessageId = `brief:${digest}`;
      const messageId = `result:${digest}`;
      const brief = worker.brief || "Bot Mode worker task";
      const transcript = await execution.transcript?.(conversationId);
      if (transcript?.metadata?.task && transcript.metadata.task.startedByDeviceId !== this.hostDeviceId) continue;
      const removed = new Set(transcript?.removedMessageIds ?? []);
      if (!transcript || (!removed.has(userMessageId)
          && !transcriptMessages(transcript.items).some(message => message.messageId === userMessageId))) {
        await execution.recordTask({ phase: "started", parentThreadId: askedBy, taskId, brief, runId, userMessageId,
          executorEpoch, profileId: worker.profileId });
      }
      const state = worker.status === "settled" ? echoesHermesFrame(worker.text) ? "interrupted" : "complete"
        : worker.status === "cancelled" ? "cancelled"
        : worker.status === "ambiguous" ? "interrupted" : worker.status === "failed" ? "error" : undefined;
      // A live Tauri receipt may still be on its way. Settle only once the host has
      // handled its original offer. Reopened tasks are recovered from Hermes directly.
      if (!state || this.backgroundRuns.has(worker.deliveryId)) continue;
      const status = state === "complete" ? "final" : state === "cancelled" ? "cancelled" : "error";
      const parts = worker.tools.flatMap((tool, ordinal) => safeDurableParts({
        kind: "tool", requestId: runId, sessionId,
        payload: { id: tool.id, name: tool.name, inputText: tool.input, result: tool.result,
          status: tool.result === null ? "cancelled" : "completed" },
      }, messageId, ordinal));
      const saved = await this.savedReply(conversationId, messageId);
      const missingTool = parts.some(part => part.kind === "tool" && !saved?.parts.some(existing =>
        existing.kind === "tool" && existing.toolCallId === part.toolCallId && existing.resultText === part.resultText));
      if (!removed.has(messageId) && (saved?.status !== status || saved.text !== worker.text || missingTool)) {
        if (worker.text) appendTranscriptText(parts, messageId, parts.length, worker.text);
        await execution.recordSettled({ run: { conversationId, runId, userMessageId, state,
          errorCode: state === "interrupted" ? "worker_outcome" : null }, reply: { messageId, status,
          text: worker.text, parts, finishReason: state === "complete" ? "stop" : state === "cancelled" ? "cancelled" : "error",
          route: worker.profileId } }, executorEpoch);
      }
      if (!await this.recorded(askedBy, `task-report:${taskId}`)) {
        await execution.recordTask({ phase: "finished", parentThreadId: askedBy, taskId, brief, state, summary: worker.text });
      }
    }
    if (execution.recordCompletion) {
      const transcript = snapshot.continuations.length ? await execution.transcript?.(parentThreadId) : undefined;
      const logged = transcript ? transcriptMessages(transcript.items) : [];
      for (const reply of snapshot.continuations) {
        if ((!reply.text && !reply.resultReports?.length) || !/^[a-zA-Z0-9_-]{1,128}$/.test(reply.id)) continue;
        const messageId = `hermes-bot-admission:${reply.id}`;
        if (await this.recorded(parentThreadId, messageId)) continue;
        // A reply already saved with its Report lines as text stays the only copy.
        if (reply.resultReports?.length && logged.some(message => message.messageId.startsWith("hermes-completion:")
          && isReportReplyText(message.text, reply))) continue;
        await execution.recordCompletion(parentThreadId, messageId, reply.text, safeToolResultReports(reply.resultReports) ?? []);
        await this.notifyCommitted(parentThreadId);
      }
    }
    return snapshot;
  }

  private async completionReports(completion: HarnessCompletion, conversationId: string) {
    const worker = completion.workerResult;
    if (!worker) return [];
    if (worker.sourceConversationId !== conversationId || worker.sourceSessionId !== completion.sessionId) {
      throw new Error("Worker result belongs to another companion conversation.");
    }
    const digest = await conversationWorkspaceValueDigest({ deliveryId: worker.deliveryId });
    if (worker.taskConversationId !== taskThreadId(conversationId, digest.slice(0, 48)) || worker.taskRunId !== `bot:${worker.deliveryId}`) {
      throw new Error("Worker result changed its durable task identity.");
    }
    const source = await this.repository.getRun(worker.sourceRunId);
    const run = await this.repository.getRun(worker.taskRunId);
    const pausedGoal = run?.state === "interrupted" && run.errorCode === "worker_paused";
    if (source?.conversationId !== conversationId || run?.conversationId !== worker.taskConversationId
      || (run.state !== "complete" && !pausedGoal) || run.assistantMessageId !== `result:${digest}`) {
      throw new Error("Worker notice has no matching durable completion or native goal pause.");
    }
    // A verified pause can explain its blocker, but cannot release report links
    // or turn the pending goal into a successful outcome.
    if (pausedGoal) return [];
    // Only successful write receipts from this exact completed task may
    // accompany its companion continuation. Generated file links are ignored.
    const reports = (await this.savedReply(worker.taskConversationId, run.assistantMessageId))?.parts
      .flatMap(part => part.kind === "tool" && part.toolStatus === "succeeded" ? part.resultReports ?? [] : []) ?? [];
    return [...new Map(reports.map(report => [report.assetId, markdownReportSchema.parse(report)])).values()].slice(0, 8);
  }

  /** Only the Assistant's own main-thread run may hand work to a worker. Returns that run. */
  private async backgroundOrigin(turn: HarnessBackgroundTurn): Promise<ConversationRunSummary> {
    const session = await this.repository.getHarnessSession(turn.sourceConversationId, this.adapterId);
    if (!this.assistantIdentity(turn.sourceConversationId) || session?.harnessSessionId !== turn.sourceSessionId) {
      throw new Error("Worker handoff has no exact companion owner.");
    }
    const source = await this.repository.getRun(turn.sourceRunId);
    if (source?.conversationId !== turn.sourceConversationId) {
      throw new Error("Worker handoff has no originating run.");
    }
    return source;
  }

  private async restoreBackgroundObservation(turn: HarnessBackgroundTurn): Promise<boolean> {
    await this.backgroundOrigin(turn);
    const digest = await conversationWorkspaceValueDigest({ deliveryId: turn.deliveryId });
    const conversationId = taskThreadId(turn.sourceConversationId, digest.slice(0, 48));
    if (turn.conversationId !== conversationId || turn.runId !== turn.requestId) {
      throw new Error("Recovered delivery changed its task projection.");
    }
    const run = await this.repository.getRun(turn.requestId);
    const brief = await this.savedReply(conversationId, `brief:${digest}`);
    if (!run || run.conversationId !== conversationId || run.assistantMessageId !== `result:${digest}`
      || brief?.text !== turn.brief) {
      throw new Error("Recovered delivery has no original durable admission.");
    }
    // Terminal cancellation/success and uncertain side effects stay terminal.
    // Only the native admission-backed monitor may reconcile a known pause or
    // restart. It never starts a prompt or a task and never streams new input.
    if (run.state === "complete") return true;
    if (["cancelled", "error"].includes(run.state)
      || (run.state === "interrupted" && !["host_restart", "worker_paused"].includes(run.errorCode ?? ""))) return false;
    if (!["running", "cancelling", "interrupted"].includes(run.state)) throw new Error("Unstarted work cannot be recovered by observation.");
    this.publishBackgroundProfile(turn, conversationId);
    const written = await this.savedReply(conversationId, run.assistantMessageId);
    this.backgroundRuns.set(turn.deliveryId, { run, parts: [...written?.parts ?? []], text: written?.text ?? "",
      sequence: 0, sessionId: turn.sessionId, recovered: true });
    return false;
  }

  private publishBackgroundProfile(turn: HarnessBackgroundTurn, conversationId: string): void {
    // Presentation observers cannot affect admission, execution or recovery.
    try { this.onBackgroundProfile?.({ conversationId, sourceConversationId: turn.sourceConversationId,
      profileId: turn.profileId ?? "default" }); } catch { /* Observation only. */ }
  }

  private async acceptBackgroundTurn(turn: HarnessBackgroundTurn): Promise<void> {
    if (this.disposed) return;
    this.requireReady();
    if (turn.phase === "offered") {
      const existing = this.backgroundRuns.get(turn.deliveryId);
      if (existing) {
        if (existing.run.runId !== turn.requestId || existing.sessionId !== turn.sessionId) throw new Error("Duplicate worker offer changed its owner.");
        return;
      }
      const source = await this.backgroundOrigin(turn);
      const digest = await conversationWorkspaceValueDigest({ deliveryId: turn.deliveryId });
      const conversationId = taskThreadId(turn.sourceConversationId, digest.slice(0, 48));
      await this.repository.admitRun({ conversationId, runId: turn.requestId, userMessageId: `brief:${digest}`,
        assistantMessageId: `result:${digest}`, requestedByDeviceId: this.hostDeviceId, harnessKind: this.harnessKind,
        createdAtMs: Date.now() });
      const started = await this.repository.startRun({ conversationId, runId: turn.requestId, adapterId: this.adapterId,
        harnessSessionId: turn.sessionId, startedAtMs: Date.now() });
      const execution = this.replicatedExecution;
      if (!execution?.recordTask) throw new Error("This device cannot write history until it is enrolled again.");
      await execution.recordTask({ phase: "started", taskId: digest.slice(0, 48),
        parentThreadId: turn.sourceConversationId, brief: turn.brief, userMessageId: `brief:${digest}`, runId: turn.requestId,
        executorEpoch: this.requireReady().hostEpoch, parentTurnId: source.userMessageId,
        ...(turn.profileId ? { profileId: turn.profileId } : {}) });
      // Hermes' committed record of this delivery may already be saved when its offer arrives late. Its tool
      // calls stay; the live text and events still settle the reply.
      const committed = await this.savedReply(conversationId, `result:${digest}`);
      const parts = committed?.parts.filter(part => part.kind === "tool").map((part, ordinal) => ({ ...part, ordinal })) ?? [];
      this.backgroundRuns.set(turn.deliveryId, { run: started, parts, text: "", sequence: 0, sessionId: turn.sessionId,
        ...(turn.sourceSessionId.startsWith("profile/") && turn.profileId ? { teammate: turn.profileId } : {}) });
      this.observeTeammateApprovals();
      await this.notifyCommitted(conversationId, started);
      this.publishBackgroundProfile(turn, conversationId);
      // The task is durable before Hermes can perform even its first tool call.
      await this.harness.admitBackgroundTurn?.({ deliveryId: turn.deliveryId, sourceSessionId: turn.sourceSessionId,
        conversationId, runId: turn.requestId });
      return;
    }
    if (turn.recovery === "native_delivery_v1" && !this.backgroundRuns.has(turn.deliveryId)) {
      const committed = await this.restoreBackgroundObservation(turn);
      if (committed && turn.phase === "finished" && turn.status === "settled" && (turn.nativeTaskId || turn.nativeGoal)) {
        // A crash between product commit and native ACK must resume delivery,
        // not execution or another visible completion.
        await this.harness.acknowledgeBackgroundResult?.({ deliveryId: turn.deliveryId, sourceSessionId: turn.sourceSessionId,
          conversationId: turn.conversationId!, runId: turn.requestId });
      }
      if (turn.phase === "started" || !this.backgroundRuns.has(turn.deliveryId)) return;
    }
    const owned = this.backgroundRuns.get(turn.deliveryId);
    if (!owned || owned.run.runId !== turn.requestId || (turn.conversationId !== undefined && owned.run.conversationId !== turn.conversationId)
      || owned.sessionId !== turn.sessionId) throw new Error("Worker event has no admitted task owner.");
    if (owned.recovered && turn.recovery !== "native_delivery_v1") throw new Error("Recovery observation cannot become execution.");
    const nativeReportDelivery = owned.recovered && turn.phase === "finished" && turn.status === "settled"
      && (turn.nativeTaskId !== undefined || turn.nativeGoal !== undefined) && turn.event?.kind === "tool"
      && record(turn.event.payload)?.toolCallId === `native-report:${turn.deliveryId}`
      && record(turn.event.payload)?.status === "completed";
    // Recovery does not replay historical tool progress. The native terminal
    // attachment download is fresh, verified presentation evidence for this
    // exact admitted run, and must be saved before its completion is ACKed.
    if (turn.event && (!owned.recovered || nativeReportDelivery)) {
      const nextParts = safeDurableParts(turn.event, owned.run.assistantMessageId, owned.parts.length);
      for (const part of nextParts) {
        const index = part.kind === "tool" ? owned.parts.findIndex(old => old.kind === "tool" && old.toolCallId === part.toolCallId) : -1;
        if (index >= 0 && part.kind === "tool" && owned.parts[index]?.kind === "tool") owned.parts[index] = mergeToolPart(owned.parts[index] as Extract<CanonicalConversationPart, { kind: "tool" }>, part);
        else if (owned.parts.length < 512) owned.parts.push(part);
      }
      if (turn.phase !== "finished" && turn.event.kind === "message" && turn.event.text) {
        appendTranscriptText(owned.parts, owned.run.assistantMessageId, owned.sequence, turn.event.text);
        owned.text += turn.event.text;
      }
      const showThinking = turn.event.kind === "thought" && turn.profileId
        && await this.replicatedExecution?.agentShowsThinking?.(turn.profileId);
      const projection = await this.projectHarnessEvent(owned.run, turn.event, owned.sequence++, nextParts[0],
        showThinking ? owned.parts : undefined);
      if (projection) this.notifyStream(projection, owned.run);
    }
    if (turn.phase === "finished") {
      const text = turn.text || owned.text;
      const native = Boolean(turn.nativeTaskId || turn.nativeGoal);
      // A stock teammate reply that only answers Hermes' delivery frame confirms no work.
      const echoed = turn.status === "settled" && !native && echoesHermesFrame(text);
      const settled = turn.status === "settled" && !echoed;
      const cancelled = turn.status === "cancelled";
      const paused = turn.status === "paused";
      const unconfirmed = paused || echoed || turn.status === "ambiguous";
      const result = await this.finalizeRun({ conversationId: owned.run.conversationId, runId: owned.run.runId,
        text, parts: settleTranscriptText(owned.parts, owned.run.assistantMessageId, owned.sequence, owned.text, text),
        finishReason: settled ? "stop" : cancelled || paused ? "cancelled" : "error",
        state: settled ? "complete" : cancelled ? "cancelled" : unconfirmed ? "interrupted" : "error",
        completedAtMs: Date.now(), ...(owned.recovered ? { recoveredOwner: { adapterId: this.adapterId, harnessSessionId: owned.sessionId } } : {}), ...(paused ? { errorCode: "worker_paused", errorMessage: "Work is paused. The original goal remains pending." }
          : settled || cancelled ? {} : { errorCode: "worker_outcome", errorMessage: echoed
            ? "The worker only acknowledged the request. No result was confirmed."
            : "Hermes did not confirm completion. This work was not replayed." }) });
      this.backgroundRuns.delete(turn.deliveryId);
      try {
        const digest = await conversationWorkspaceValueDigest({ deliveryId: turn.deliveryId });
        await this.replicatedExecution?.recordTask?.({ phase: "finished", taskId: digest.slice(0, 48),
          parentThreadId: turn.sourceConversationId, brief: turn.brief,
          state: settled ? "complete" : cancelled ? "cancelled" : unconfirmed ? "interrupted" : "error", summary: text });
      } catch { this.onError?.(safeHostServiceError()); }
      await this.notifyCommitted(owned.run.conversationId);
      if (turn.sourceSessionId.startsWith("profile/assistant-companion/")) {
        this.observePendingBotHistory(turn.sourceConversationId, turn.sourceSessionId);
      }
      if (((settled && (turn.nativeTaskId || turn.nativeGoal)) || (paused && turn.nativeGoal)) && this.harness.acknowledgeBackgroundResult) await this.harness.acknowledgeBackgroundResult({
        deliveryId: turn.deliveryId, sourceSessionId: turn.sourceSessionId,
        conversationId: owned.run.conversationId, runId: owned.run.runId,
      });
    }
  }

  private enqueueRun(run: ConversationRunSummary, prompt: string, recoveredOwner?: NativeHumanObservation["owner"]): void {
    const prior = this.conversationQueues.get(run.conversationId) ?? Promise.resolve();
    const queued = prior
      .catch(() => undefined)
      .then(() => this.semaphore.use(() => this.executeRun(run, prompt, recoveredOwner)))
      .catch(async () => {
        const error = safeHostServiceError();
        try {
          const result = await this.finalizeRun({
            conversationId: run.conversationId, runId: run.runId, text: "", parts: [],
            state: "error", finishReason: "error", completedAtMs: Date.now(),
            ...(recoveredOwner ? { recoveredOwner } : {}),
            errorCode: "harness_error", errorMessage: error.message,
          });
          if (!result.duplicate) await this.notifyCommitted(run.conversationId, run);
        } catch {
          // The executor store can be unavailable even for failure settlement.
        }
        this.onError?.(error, run);
      })
      .finally(() => {
        this.pendingRunAborts.delete(run.runId);
        this.onRunSettled?.(run);
        if (this.conversationQueues.get(run.conversationId) === queued) {
          this.conversationQueues.delete(run.conversationId);
        }
        if (this.replicatedExecution?.pendingTurns) void this.admitReplicatedTurns(run.conversationId);
      });
    this.conversationQueues.set(run.conversationId, queued);
  }

  /**
   * A message is on its way, such as one being spoken: choose its model route
   * and open its session now. Calling again while that is current does nothing.
   */
  prepareTurn(conversationId: string): void {
    if (this.disposed || this.appMaintenance || !this.metadata) return;
    const held = this.preparedTurns.get(conversationId);
    if (held && (held.readyAtMs === undefined || Date.now() - held.readyAtMs < PREPARED_TURN_MS)) return;
    const turn: PreparedTurn = { started: false, work: Promise.resolve(undefined) };
    this.preparedTurns.set(conversationId, turn);
    turn.work = (this.conversationQueues.get(conversationId) ?? Promise.resolve())
      .then(async () => {
        if (this.disposed || this.appMaintenance || this.preparedTurns.get(conversationId) !== turn) return undefined;
        turn.started = true;
        const inputs = await this.routeInputs?.(conversationId);
        const route = await this.prepareRoute?.(conversationId) ?? null;
        return { route, inputs, sessionId: await this.ensureHarnessSession(conversationId) };
      })
      // The turn itself prepares again and reports what is wrong.
      .catch(() => undefined)
      .finally(() => { turn.readyAtMs = Date.now(); });
  }

  /** The prepared turn, used once and only while everything it was based on still holds. */
  private async takePreparedTurn(conversationId: string): Promise<{ route: string | null; sessionId: string } | undefined> {
    const turn = this.preparedTurns.get(conversationId);
    this.preparedTurns.delete(conversationId);
    // One that has not started waits for this very run.
    if (!turn?.started) return undefined;
    const prepared = await turn.work;
    if (!prepared || Date.now() - turn.readyAtMs! >= PREPARED_TURN_MS) return undefined;
    try {
      const [inputs, stored] = await Promise.all([
        this.routeInputs?.(conversationId),
        this.repository.getHarnessSession(conversationId, this.adapterId),
      ]);
      return inputs === prepared.inputs && stored?.state === "active" && stored.harnessSessionId === prepared.sessionId
        ? prepared : undefined;
    } catch { return undefined; }
  }

  private async executeRun(run: ConversationRunSummary, prompt: string, recoveredOwner?: NativeHumanObservation["owner"]): Promise<void> {
    if (this.disposed) return;
    if (!recoveredOwner) {
      const recoverable = await this.repository.listRecoverableRuns();
      const stillQueued = recoverable.some((candidate) =>
        candidate.runId === run.runId
        && candidate.conversationId === run.conversationId
        && candidate.state === "queued");
      if (!stillQueued) return;
    }
    const fence = recoveredOwner ? undefined : this.replicatedExecution;
    if (fence) {
      // A replica that cannot answer is not permission, and must not leave the run queued.
      const decision = await fence.readRunAdmission(run).catch(() => "incomplete" as const);
      if (decision === "waiting_ancestor") return;
      if (decision !== "ready") return this.closeUnrun(run, decision);
    }
    let sessionId: string;
    let showThinking = false;
    const summaryOnly = !recoveredOwner && Boolean(this.assistantIdentity(run.conversationId)) && isAssistantTaskSummaryRequest(prompt);
    let preparing: "configure_model" | "prepare_session" = "prepare_session";
    try {
      // Apply the profile's model route before creating or resuming its ACP session
      // so fresh Gateway sessions read the updated config.yaml and existing sessions
      // align via stock ACP `session/set_model`.
      const prepared = recoveredOwner || summaryOnly ? undefined : await this.takePreparedTurn(run.conversationId);
      if (!recoveredOwner && !summaryOnly && this.prepareRoute) {
        preparing = "configure_model";
        const route = prepared ? prepared.route : await this.prepareRoute(run.conversationId);
        if (route) {
          this.routes.set(run.runId, route);
          this.onRunRoute?.(run, route);
        }
        preparing = "prepare_session";
      }
      // Results that settled while the app was closed land before this question, not after it.
      if (!recoveredOwner && this.assistantIdentity(run.conversationId)) await this.awaitStartupBotHistory();
      sessionId = recoveredOwner?.harnessSessionId ?? prepared?.sessionId ?? await this.ensureHarnessSession(run.conversationId);
      const profileId = run.conversationId.split(":task:")[0] || run.conversationId;
      showThinking = await this.replicatedExecution?.agentShowsThinking?.(profileId) ?? false;
    } catch (error) {
      const modelError = error instanceof ModelRouteUnavailableError ? error : undefined;
      const unavailable = error instanceof CompanionGatewayUnavailableError ? error : undefined;
      if (modelError) preparing = "configure_model";
      const code = unavailable ? "companion_gateway_unavailable"
        : preparing === "configure_model" ? "model_unavailable" : "harness_context_unavailable";
      const detail = error instanceof Error ? error.message.trim() : "";
      const message = modelError?.message ?? unavailable?.message
        ?? (preparing === "configure_model"
          ? (detail && detail !== SAFE_MODEL_ROUTE_ERROR_MESSAGE
            ? `${SAFE_MODEL_ROUTE_ERROR_MESSAGE} (${detail})`
            : SAFE_MODEL_ROUTE_ERROR_MESSAGE)
          : SAFE_HARNESS_CONTEXT_ERROR_MESSAGE);
      console.error("[Assistant][ConversationHostService] run failed", { stage: preparing, code, detail: detail || undefined });
      const result = await this.finalizeRun({
        conversationId: run.conversationId,
        runId: run.runId,
        text: "",
        parts: [],
        finishReason: "error",
        state: "error",
        completedAtMs: Date.now(),
        ...(recoveredOwner ? { recoveredOwner } : {}),
        errorCode: code,
        errorMessage: message,
      });
      if (!result.duplicate) await this.notifyCommitted(run.conversationId, run);
      this.onError?.(modelError ?? unavailable ?? new Error(message), run);
      return;
    }
    if (fence) {
      const reservation: RunReservation = await fence.reserveSessionRun(run, this.requireReady().hostEpoch, this.adapterId, sessionId)
        .catch(() => ({ decision: "incomplete" as const }));
      if (reservation.decision === "waiting_ancestor") return;
      if (reservation.decision !== "ready") return this.closeUnrun(run, reservation.decision);
      if (reservation.branchContext) {
        if (new TextEncoder().encode(reservation.branchContext).byteLength > 32 * 1024) {
          throw new Error("Replicated branch context exceeds its byte limit.");
        }
        prompt = reservation.branchContext + "\n\n" + prompt;
      }
    }
    const running = recoveredOwner ? run : await this.repository.startRun({
      conversationId: run.conversationId,
      runId: run.runId,
      adapterId: this.adapterId,
      harnessSessionId: sessionId,
      startedAtMs: Date.now(),
    });
    if (!recoveredOwner) await this.recordRunState(running, "running");
    const controller = new AbortController();
    this.activeControllers.set(run.runId, controller);
    if (this.pendingRunAborts.has(run.runId)) {
      const reason = this.pendingRunAborts.get(run.runId);
      this.pendingRunAborts.delete(run.runId);
      controller.abort(reason);
    }
    let streamSequence = 0;
    let accumulatedText = "";
    let finalText = "";
    let finalizationAttempted = false;
    let stage = "prompt";
    let nativeHumanOutcome = false;
    let turnMetrics: ReplyMetrics | undefined;
    const parts: CanonicalConversationPart[] = [];
    this.liveReplies.set(run.assistantMessageId, { conversationId: run.conversationId, runId: run.runId, text: "", parts });
    try {
      this.notifyStream({
        conversationId: run.conversationId,
        runId: run.runId,
        messageId: run.assistantMessageId,
        streamSequence: streamSequence++,
        kind: "status",
        text: "Responding",
      }, run);
      let assistantContext: import("@assistant/core/conversation").AssistantTaskContext | undefined;
      if (!recoveredOwner && this.assistantIdentity(run.conversationId)) {
        try {
          const threads = (await this.replicatedExecution!.readLog!({ hostDeviceId: this.hostDeviceId, hostEpoch: this.requireReady().hostEpoch }))
            .map(thread => thread.conversation);
          assistantContext = assistantTaskContext(threads, {
            hostDeviceId: this.hostDeviceId, personaConversationId: run.conversationId, hasMore: false,
          });
        } catch {
          assistantContext = { version: 1, coverage: "unavailable", hasMore: false, tasks: [] };
        }
      }
      // Explicit status overviews use only the authoritative reply-state snapshot.
      // They still finalize through this run owner and its normal turn gate. No
      // generative text can introduce unsupported times, task success, or stream
      // those claims before the final response. Ordinary requests stay on Hermes.
      if (assistantContext && isAssistantTaskSummaryRequest(prompt)) {
        if (controller.signal.aborted) throw abortError();
        finalText = renderAssistantTaskSummary(assistantTaskSummary(assistantContext));
      } else {
        stage = recoveredOwner ? "observe_prompt" : "prompt";
        const events = recoveredOwner
          ? this.harness.observeHumanTurn!(sessionId, {requestId:run.runId,conversationId:run.conversationId}, controller.signal)
          : this.harness.prompt(
          sessionId,
          { text: prompt, requestId: run.runId, conversationId: run.conversationId, ...(assistantContext ? { assistantContext } : {}) },
          controller.signal,
        );
        for await (const event of events) {
          if (controller.signal.aborted) throw abortError();
          if (event.kind === "screen") {
            const image = toolResultImageSchema.safeParse(event.resultImage);
            const tool = parts.find((part) => part.kind === "tool" && part.toolCallId === event.toolCallId);
            if (image.success && tool?.kind === "tool") {
              tool.resultImages = [...(tool.resultImages ?? []).filter((previous) => previous.assetId !== image.data.assetId), image.data].slice(0, 16);
              this.notifyStream({ conversationId: run.conversationId, runId: run.runId,
                messageId: run.assistantMessageId, streamSequence: streamSequence++, kind: "tool", part: tool }, run);
            }
            try {
              await this.onScreenFrame?.({
                conversationId: run.conversationId,
                runId: run.runId,
                captureId: event.captureId,
                dataUrl: event.dataUrl,
              });
            } catch {
              this.reportProjectionFailure(run);
            }
            continue;
          }
          if (event.kind === "compaction") {
            await this.recordCompaction(running, event);
          }
          const eventParts = safeDurableParts(event, run.assistantMessageId, parts.length);
          for (const [partIndex, part] of eventParts.entries()) {
            const existingIndex = parts.findIndex((candidate) =>
              (part.kind === "tool"
                && candidate.kind === "tool"
                && candidate.toolCallId === part.toolCallId)
              || (part.kind === "source"
                && candidate.kind === "source"
                && candidate.sourceId === part.sourceId));
            if (existingIndex >= 0) {
              const previous = parts[existingIndex]!;
              const merged = part.kind === "tool" && previous.kind === "tool"
                ? mergeToolPart(previous, part)
                : { ...part, ordinal: previous.ordinal };
              parts[existingIndex] = merged;
              eventParts[partIndex] = merged;
            } else if (parts.length < 512) {
              parts.push(part);
            }
          }
          if (event.kind === "message" && event.text) {
            appendTranscriptText(parts, run.assistantMessageId, streamSequence, event.text);
            accumulatedText += event.text;
          }
          const projected = await this.projectHarnessEvent(running, event, streamSequence++, eventParts[0],
            showThinking ? parts : undefined);
          if (event.kind === "complete") {
            nativeHumanOutcome = event.nativeHumanOutcome === true;
            finalText = event.text || accumulatedText;
            turnMetrics = sanitizeReplyMetrics(event.metrics);
            observeTurn(run.conversationId.split(":task:")[0] || run.conversationId, event.metrics);
          }
          if (projected) this.notifyStream(projected, run);
        }
      }
      finalText ||= accumulatedText;
      if (!finalText.trim() && parts.length === 0) throw EMPTY_HARNESS_REPLY;
      finalizationAttempted = true;
      stage = "finalize_reply";
      const result = await this.finalizeRun({
        conversationId: run.conversationId,
        runId: run.runId,
        text: finalText,
        parts: settleTranscriptText(parts, run.assistantMessageId, streamSequence, accumulatedText, finalText),
        finishReason: "stop",
        state: "complete",
        completedAtMs: Date.now(),
        ...(recoveredOwner ? { recoveredOwner } : {}),
        ...(nativeHumanOutcome ? { nativeHumanOutcome: true } : {}),
        ...(turnMetrics ? { metrics: turnMetrics } : {}),
      });
      if (!result.duplicate) await this.notifyCommitted(run.conversationId, run);
      if (this.assistantIdentity(run.conversationId)) await this.queueBotHistoryProjection(run.conversationId, sessionId);
    } catch (error) {
      // The explicit stop ACK carries a terminal Hermes receipt. An ordinary
      // observer AbortError carries no such authority.
      if (controller.signal.reason instanceof HarnessNativeHumanOutcomeError) error = controller.signal.reason;
      const unknown = error instanceof HarnessOutcomeUnknownError ? error : null;
      const modelError = error instanceof ModelRouteUnavailableError ? error : null;
      const gatewayError = error instanceof CompanionGatewayUnavailableError ? error : null;
      const confirmedNative = error instanceof HarnessNativeHumanOutcomeError ? error : null;
      const cancelled = !unknown && (error instanceof HarnessNativeHumanOutcomeError
        ? error.outcome === "cancelled" : controller.signal.aborted || isAbort(error));
      const errorCode = unknown ? "native_human_outcome" : cancelled ? undefined
        : gatewayError ? "companion_gateway_unavailable" : modelError ? "model_unavailable"
        : error === EMPTY_HARNESS_REPLY ? "empty_reply" : "harness_error";
      const publicError = unknown ?? confirmedNative ?? gatewayError ?? modelError
        ?? (error === EMPTY_HARNESS_REPLY ? EMPTY_HARNESS_REPLY : safeHostServiceError(error));
      if (!cancelled) console.error("[Assistant][ConversationHostService] run failed", { stage, code: errorCode });
      const result = await this.finalizeRun({
        conversationId: run.conversationId,
        runId: run.runId,
        text: "",
        parts: finalizationAttempted ? [] : parts.filter(part => part.kind !== "text").map((part) =>
          part.kind === "tool" && (part.toolStatus === "pending" || part.toolStatus === "running" || part.toolStatus === "approval_required")
            ? { ...part, status: cancelled ? "cancelled" as const : "error" as const,
                toolStatus: cancelled ? "cancelled" as const : "failed" as const }
            : part),
        finishReason: cancelled ? "cancelled" : "error",
        state: unknown ? "interrupted" : cancelled ? "cancelled" : "error",
        completedAtMs: Date.now(),
        ...(recoveredOwner ? { recoveredOwner } : {}),
        ...(sessionId.startsWith("companion:") && (confirmedNative || unknown) ? { nativeHumanOutcome: true } : {}),
        errorCode,
        errorMessage: cancelled ? undefined : publicError.message,
      });
      if (!result.duplicate) await this.notifyCommitted(run.conversationId, run);
      if (!cancelled) this.onError?.(publicError, run);
    } finally {
      this.activeControllers.delete(run.runId);
      this.liveReplies.delete(run.assistantMessageId);
      this.pendingRunAborts.delete(run.runId);
    }
  }

  /** Finish a committed run the harness must never see. */
  private async closeUnrun(run: ConversationRunSummary, decision: "not_run_diverged" | "incomplete"): Promise<void> {
    const code = decision === "not_run_diverged" ? decision : "history_unavailable";
    // Diverged turns use the replica's divergence notice instead of a reply.
    if (decision === "not_run_diverged") await this.replicatedExecution!.recordDiverged(run, this.requireReady().hostEpoch);
    const result = await this.finalizeRun({
      conversationId: run.conversationId, runId: run.runId, text: "", parts: [], finishReason: "error",
      state: "interrupted", completedAtMs: Date.now(), errorCode: code, errorMessage: NOT_RUN_MESSAGES[code],
    });
    if (!result.duplicate) await this.notifyCommitted(run.conversationId, run);
  }

  private async ensureHarnessSession(conversationId: string): Promise<string> {
    await this.harness.start();
    const stored = await this.repository.getHarnessSession(conversationId, this.adapterId);
    // An agent's thread (including the main Conversation `assistant-companion`) runs in
    // its named Hermes profile via stock ACP -> Gateway. Its session id names that
    // profile, so a session from another profile or legacy `companion:` owner is replaced.
    const profile = await this.replicatedExecution?.agentProfile?.(conversationId);
    const logicalId = this.assistantIdentity(conversationId);
    if (!profile && logicalId && this.harness.resolveCompanionSession) {
      const cwd = stored?.cwd ?? await this.workspaceForConversation?.(conversationId);
      let selected = await this.harness.resolveCompanionSession({ cwd, metadata: { assistantConversationId: conversationId, logicalAssistantId: logicalId,
        ...(stored ? { harnessSessionId: stored.harnessSessionId } : {}) } });
      if (!selected && stored?.harnessSessionId.startsWith("companion:")) {
        // Rollback restores the recorded ordinary session without erasing either history.
        const lineage = await this.repository.listHarnessLineage(logicalId);
        selected = [...lineage].reverse().find(entry => !entry.harnessSessionId.startsWith("companion:"))?.harnessSessionId;
        if (selected) await this.harness.loadSession(selected, { cwd });
        else selected = await this.harness.createSession({ cwd });
      }
      if (selected) {
        if (stored?.harnessSessionId !== selected) {
          const lineage = await this.repository.listHarnessLineage(logicalId);
          const parent = lineage.find(entry => entry.harnessSessionId === stored?.harnessSessionId);
          const cursor = await this.threadCursor(conversationId);
          await this.repository.saveHarnessLineage({ entry: { lineageEntryId: globalThis.crypto.randomUUID(), logicalAssistantId: logicalId,
            conversationId, adapterId: this.adapterId, harnessKind: this.harnessKind, harnessSessionId: selected,
            parentLineageEntryId: parent?.lineageEntryId ?? null, checkpointId: null, reason: stored ? "migration" : "initial",
            sourceHeadCursor: cursor, createdAt: new Date().toISOString(), retiredAt: null } });
        }
        await this.saveBinding({ conversationId, adapterId: this.adapterId, harnessKind: this.harnessKind,
          harnessSessionId: selected, cwd, state: "active", updatedAtMs: Date.now() });
        await this.reportHarnessSessionEvidence(conversationId, selected, stored?.harnessSessionId === selected ? "loaded" : "created");
        return selected;
      }
    }
    if (stored && /^profile\/([^/]+)\//u.exec(stored.harnessSessionId)?.[1] === profile) {
      if (!this.harness.metadata.capabilities.sessionLoad) {
        throw new Error("The selected harness cannot restore conversation sessions.");
      }
      try {
        const loaded = await this.harness.loadSession(stored.harnessSessionId, { cwd: stored.cwd });
        await this.saveBinding({
          conversationId,
          adapterId: this.adapterId,
          harnessKind: this.harnessKind,
          harnessSessionId: loaded.sessionId,
          cwd: stored.cwd,
          state: "active",
          updatedAtMs: Date.now(),
        });
        await this.reportHarnessSessionEvidence(
          conversationId,
          loaded.sessionId,
          "loaded",
        );
        return loaded.sessionId;
      } catch {
        await this.repository.saveHarnessSession({
          conversationId,
          adapterId: this.adapterId,
          harnessKind: this.harnessKind,
          harnessSessionId: stored.harnessSessionId,
          cwd: stored.cwd,
          state: "unavailable",
          updatedAtMs: Date.now(),
        });
        throw new Error(SAFE_HARNESS_CONTEXT_ERROR_MESSAGE);
      }
    }
    const cwd = this.harnessKind === "hermes"
      ? await this.workspaceForConversation?.(conversationId) : undefined;
    const sessionId = await this.harness.createSession({
      cwd,
      metadata: {
        assistantConversationId: conversationId,
        logicalAssistantId: this.assistantIdentity(conversationId),
        ...(profile ? { profileId: profile } : {}),
      },
    });
    await this.saveBinding({
      conversationId,
      adapterId: this.adapterId,
      harnessKind: this.harnessKind,
      harnessSessionId: sessionId,
      cwd,
      state: "active",
      updatedAtMs: Date.now(),
    });
    const logicalAssistantId = this.assistantIdentity(conversationId);
    if (logicalAssistantId) {
      const lineage = stored ? await this.repository.listHarnessLineage(logicalAssistantId) : [];
      const parent = stored ? lineage.find(entry => entry.harnessSessionId === stored.harnessSessionId) : undefined;
      const cursor = await this.threadCursor(conversationId);
      await this.repository.saveHarnessLineage({
        entry: {
          lineageEntryId: globalThis.crypto.randomUUID(),
          logicalAssistantId,
          conversationId,
          adapterId: this.adapterId,
          harnessKind: this.harnessKind,
          harnessSessionId: sessionId,
          parentLineageEntryId: parent?.lineageEntryId ?? null,
          checkpointId: null,
          reason: stored ? "migration" : "initial",
          sourceHeadCursor: cursor,
          createdAt: new Date().toISOString(),
          retiredAt: null,
        },
      });
      // Named profiles own their memory through Hermes. The legacy bridge
      // has no profile argument, so keep its snapshot on the unprofiled path.
      if (!profile && this.harness.memoryStatus) {
        const status = await this.harness.memoryStatus();
        await this.repository.saveMemoryProviderStatus({
          logicalAssistantId,
          status,
        });
      }
    }
    await this.reportHarnessSessionEvidence(conversationId, sessionId, "created");
    return sessionId;
  }

  private async recordCompaction(
    run: ConversationRunSummary,
    event: Extract<HarnessEvent, { kind: "compaction" }>,
  ): Promise<void> {
    const logicalAssistantId = this.assistantIdentity(run.conversationId);
    const continuationSessionId = event.payload.continuationSessionId;
    if (!logicalAssistantId || !continuationSessionId) return;
    const checkpoints = await this.repository.listCompactionCheckpoints(logicalAssistantId);
    if (checkpoints.some((checkpoint) =>
      checkpoint.continuationSessionId === continuationSessionId)) {
      return;
    }
    const parentCheckpoint = checkpoints.at(-1);
    const sourceFromCursor = parentCheckpoint
      ? (BigInt(parentCheckpoint.sourceThroughCursor) + 1n).toString()
      : "0";
    const messages = await this.threadMessages(run.conversationId);
    const sourceThroughCursor = String(messages.length);
    if (BigInt(sourceFromCursor) > BigInt(sourceThroughCursor)) return;
    // The thread's messages since the previous checkpoint, as the log holds them.
    const sourceChanges = messages.slice(Math.max(0, Number(sourceFromCursor) - 1))
      .map(message => ({ messageId: message.messageId, role: message.role, text: message.text, status: message.status }));
    const sourceDigest = await conversationWorkspaceValueDigest({
      logicalAssistantId,
      conversationId: run.conversationId,
      sourceFromCursor,
      sourceThroughCursor,
      changes: sourceChanges,
    });
    const checkpointIdentity = await conversationWorkspaceValueDigest({
      logicalAssistantId,
      continuationSessionId,
      sourceThroughCursor,
      sourceDigest,
    });
    const checkpointId = `checkpoint:${checkpointIdentity.slice(0, 48)}`;
    const createdAt = new Date().toISOString();
    const doctor = await this.harness.doctor().catch(() => undefined);
    const checkpoint = await this.repository.saveCompactionCheckpoint({
      checkpoint: {
        checkpointId,
        logicalAssistantId,
        conversationId: run.conversationId,
        parentCheckpointId: parentCheckpoint?.checkpointId ?? null,
        sourceFromCursor,
        sourceThroughCursor,
        sourceDigest,
        harnessKind: this.harnessKind,
        harnessVersion: doctor?.version ?? null,
        modelId: stringMetadata(event.payload.metadata, "modelId"),
        promptVersion: "hermes-acp-provenance-v1",
        continuationSessionId,
        createdAt,
      },
    });
    const lineage = await this.repository.listHarnessLineage(logicalAssistantId);
    const parentLineage = lineage.at(-1);
    const lineageIdentity = await conversationWorkspaceValueDigest({
      logicalAssistantId,
      continuationSessionId,
      checkpointId,
    });
    await this.repository.saveHarnessLineage({
      entry: {
        lineageEntryId: `lineage:${lineageIdentity.slice(0, 48)}`,
        logicalAssistantId,
        conversationId: run.conversationId,
        adapterId: this.adapterId,
        harnessKind: this.harnessKind,
        harnessSessionId: continuationSessionId,
        parentLineageEntryId: parentLineage?.lineageEntryId ?? null,
        checkpointId: checkpoint.checkpointId,
        reason: "compaction",
        sourceHeadCursor: sourceThroughCursor,
        createdAt,
        retiredAt: null,
      },
    });
  }

  private async reportHarnessSessionEvidence(
    conversationId: string,
    harnessSessionId: string,
    resolution: "created" | "loaded",
  ): Promise<void> {
    if (!this.onHarnessSessionEvidence) return;
    const harnessSessionDigest = await conversationWorkspaceValueDigest({
      adapterId: this.adapterId,
      harnessSessionId,
    });
    try {
      await this.onHarnessSessionEvidence({
        conversationId,
        harnessSessionDigest,
        resolution,
      });
    } catch {
      this.reportProjectionFailure();
    }
  }

  private async notifyCommitted(
    conversationId: string,
    run?: ConversationRunSummary,
  ): Promise<void> {
    try {
      await this.onCommitted?.(conversationId);
    } catch {
      // The commit is already durable. Live updates and local UI refresh are
      // recoverable, so an offline observer must not turn a successful change
      // into an error or cause a finalized run to be finalized again.
      this.reportProjectionFailure(run);
    }
  }

  private notifyStream(
    event: ConversationStreamProjection,
    run?: ConversationRunSummary,
  ): void {
    if (event.kind === "text" && event.text) {
      const previous = this.liveReplies.get(event.messageId);
      this.liveReplies.set(event.messageId, { conversationId: event.conversationId, runId: event.runId,
        text: ((previous?.text ?? "") + event.text).slice(0, 20_000), parts: previous?.parts ?? [] });
      if (this.liveReplies.size > 128) this.liveReplies.delete(this.liveReplies.keys().next().value!);
    }
    // Streaming is explicitly ephemeral. Durable final state and cursor
    // synchronization remain authoritative when a subscriber disconnects, so
    // the turn never waits for a piece to reach another device.
    try {
      void this.onStream?.(event)?.catch(() => this.reportProjectionFailure(run));
    } catch {
      this.reportProjectionFailure(run);
    }
  }

  private reportProjectionFailure(run?: ConversationRunSummary): void {
    try {
      this.onError?.(new Error(SAFE_PROJECTION_DELIVERY_ERROR_MESSAGE), run);
    } catch {
      // Diagnostics observers cannot become a run or commit owner.
    }
  }

  private async promptTextForRun(run: ConversationRunSummary): Promise<string> {
    const prompt = (await this.threadMessages(run.conversationId)).find(message => message.messageId === run.userMessageId);
    if (prompt) return prompt.text;
    throw new Error(`Queued run ${run.runId} has no durable user prompt.`);
  }

  private async threadMessages(conversationId: string) {
    const transcript = await this.replicatedExecution?.transcript?.(conversationId);
    return transcript ? transcriptMessages(transcript.items) : [];
  }

  /** How far a thread has got, for lineage records. */
  private async threadCursor(conversationId: string): Promise<string> {
    return String((await this.threadMessages(conversationId)).length);
  }

  private async projectHarnessEvent(
    run: ConversationRunSummary,
    event: HarnessEvent,
    streamSequence: number,
    part?: CanonicalConversationPart,
    thinkingParts?: CanonicalConversationPart[],
  ): Promise<ConversationStreamProjection | undefined> {
    const base = {
      conversationId: run.conversationId,
      runId: run.runId,
      messageId: run.assistantMessageId,
      streamSequence,
    };
    if (event.kind === "message") {
      return { ...base, kind: "text", text: event.text, payload: event.payload };
    }
    if (event.kind === "thought") {
      if (!thinkingParts || !event.text) return undefined;
      const partId = `reasoning-${run.runId}`;
      const index = thinkingParts.findIndex(part => part.partId === partId);
      const existing = thinkingParts[index];
      if (!existing && thinkingParts.length >= 511) return undefined;
      const previous = existing?.kind === "reasoning" ? existing.text : "";
      let chunk = event.text.slice(0, 16 * 1024 - previous.length);
      if (chunk.length < event.text.length && /[\uD800-\uDBFF]$/u.test(chunk)) chunk = chunk.slice(0, -1);
      if (!chunk) return undefined;
      const delta = {
        kind: "reasoning" as const,
        partId,
        messageId: run.assistantMessageId,
        ordinal: existing?.ordinal ?? thinkingParts.length,
        status: "streaming" as const,
        text: chunk,
        collapsed: true,
      };
      thinkingParts[index < 0 ? thinkingParts.length : index] = { ...delta, text: previous + chunk };
      return {
        ...base,
        kind: "reasoning",
        text: chunk,
        part: delta,
      };
    }
    if (event.kind === "tool") {
      return { ...base, kind: "tool", part };
    }
    if (event.kind === "session" && part?.kind === "source") {
      return { ...base, kind: "source", part };
    }
    if (event.kind === "permission") {
      const safe = safeApprovalSummary(event.payload, event.permissionRequestId);
      const approvalSubjectDigest = safe.approvalSubjectDigest
        ?? await conversationWorkspaceValueDigest({
          permissionRequestId: event.permissionRequestId,
          conversationId: run.conversationId,
          runId: run.runId,
          toolCallId: safe.toolCallId,
          command: safe.command,
          allowSession: safe.allowSession,
          allowAlways: safe.allowAlways,
        });
      const requested: ReplicatedApprovalState = {
        permissionRequestId: event.permissionRequestId,
        conversationId: run.conversationId,
        runId: run.runId,
        toolCallId: safe.toolCallId,
        approvalSubjectDigest,
        title: safe.title,
        description: safe.description,
        command: safe.command ?? null,
        allowSession: safe.allowSession,
        allowAlways: safe.allowAlways,
        requestedAtMs: Date.now(),
        status: "pending",
        decidedAtMs: null,
        decidedByDeviceId: null,
        decisionCommandId: null,
        decisionDigest: null,
      };
      const existing = await this.approvalRegister(run.conversationId, event.permissionRequestId);
      if (existing && (existing.runId !== requested.runId || existing.approvalSubjectDigest !== requested.approvalSubjectDigest)) {
        throw new Error("Approval request identity was reused for a different action.");
      }
      if (!existing) await this.writeApproval(requested);
      const pending = approvalSummary((await this.approvalRegister(run.conversationId, event.permissionRequestId))!);
      return { ...base, kind: "permission", payload: pending };
    }
    if (event.kind === "complete") {
      return { ...base, kind: "status", text: "Complete" };
    }
    return undefined;
  }

  private requireReady(): ConversationWorkspaceMetadata {
    if (this.disposed) throw new Error("Conversation host service is disposed.");
    if (!this.metadata) throw new Error("Conversation host service is not initialized.");
    return this.metadata;
  }

  /** The Assistant's one conversation is its main thread; other threads are tasks. */
  private assistantIdentity(conversationId: string): string | undefined {
    return conversationId === mainThreadId(DEFAULT_AGENT_ID) ? `assistant:${this.hostDeviceId}` : undefined;
  }

  private requireAssistantIdentity(conversationId: string): string {
    const logicalAssistantId = this.assistantIdentity(conversationId);
    if (!logicalAssistantId) {
      throw new Error("Memory controls are available only for the Assistant timeline.");
    }
    return logicalAssistantId;
  }
}

function stringMetadata(
  metadata: Record<string, unknown> | undefined,
  key: string,
): string | null {
  const value = metadata?.[key];
  return typeof value === "string" && value.trim() ? value : null;
}

class Semaphore {
  private active = 0;
  private readonly waiting: Array<() => void> = [];

  constructor(private readonly limit: number) {
    if (!Number.isInteger(limit) || limit < 1) {
      throw new Error("Conversation concurrency limit must be a positive integer.");
    }
  }

  async use<T>(operation: () => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      return await operation();
    } finally {
      this.release();
    }
  }

  private acquire(): Promise<void> {
    if (this.active < this.limit) {
      this.active += 1;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.waiting.push(() => {
        this.active += 1;
        resolve();
      });
    });
  }

  private release(): void {
    this.active -= 1;
    this.waiting.shift()?.();
  }
}

/** How long a main-conversation turn waits for the startup catch-up of worker results. */
const STARTUP_BOT_HISTORY_WAIT_MS = 15_000;
const SAFE_HARNESS_ERROR_MESSAGE =
  "The assistant could not complete this response.";
const EMPTY_HARNESS_REPLY = new Error("Hermes returned no response text or tool result.");
const SAFE_HARNESS_CONTEXT_ERROR_MESSAGE =
  "The agent context for this conversation is unavailable.";
const SAFE_MODEL_ROUTE_ERROR_MESSAGE =
  "Hermes could not switch this profile to its configured model, so the message was not sent. Send it again.";
const SAFE_LAUNCH_CREDENTIALS_ERROR_MESSAGE =
  "This chat can no longer use the model credentials it was started with. Start a new conversation.";
const SAFE_PROJECTION_DELIVERY_ERROR_MESSAGE =
  "Conversation changes were saved, but a live projection could not be delivered.";

/** A reply without its Report lines, to match it against the copy whose lines became cards. */
/**
 * Whether `text` is the plain form of a reply that has report cards. The card
 * reply has no Report lines left, so the two are compared as prose, and the
 * plain form must name the same reports.
 */
function isReportReplyText(text: string, reply: { text: string; resultReports?: readonly { title: string }[] }): boolean {
  const prose = (value: string) => value.split(/\r?\n/).filter(line => !line.startsWith("Report: ")).join("\n").trim();
  return prose(text) === prose(reply.text) && (reply.resultReports ?? []).every(report => text.includes(report.title));
}

function safeHostServiceError(error?: unknown): Error {
  const text = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  if (/launch_credentials_unavailable|frozen config credentials belong to another home/i.test(text)) {
    return new Error(SAFE_LAUNCH_CREDENTIALS_ERROR_MESSAGE);
  }
  return new Error(SAFE_HARNESS_ERROR_MESSAGE);
}

function abortError(): DOMException {
  return new DOMException("Conversation run cancelled.", "AbortError");
}

function safeApprovalSummary(payload: unknown, permissionRequestId: string): {
  toolCallId: string;
  approvalSubjectDigest?: string;
  title: string;
  description: string;
  command: string | null;
  allowSession: boolean;
  allowAlways: boolean;
} {
  const envelope = record(payload);
  // Native Hermes forwards the ACP JSON-RPC request, whose toolCall is in params.
  const value = record(envelope?.params) ?? envelope;
  const nested = record(value?.toolCall) ?? record(value?.tool_call);
  const toolCallId = boundedId(
    stringValue(value, ["toolCallId", "tool_call_id"])
      ?? stringValue(nested, ["id", "toolCallId", "tool_call_id"])
      ?? permissionRequestId,
  );
  const candidateDigest = stringValue(value, [
    "approvalSubjectDigest",
    "approval_subject_digest",
  ]);
  const computerUse = isHermesComputerUsePermission(value, nested);
  const command = stringValue(record(nested?.rawInput), ["command"]);
  const computerAction = computerUse
    ? computerApprovalAction(command, stringValue(record(nested?.rawInput), ["description"]))
    : undefined;
  const actionTitle = computerAction && Object.hasOwn(HERMES_COMPUTER_ACTION_TITLES, computerAction)
    ? HERMES_COMPUTER_ACTION_TITLES[computerAction]
    : undefined;
  // Both workspace stores use this exact title to reject permanent computer-control grants.
  const title = boundedText(
    /^execute_code(?:\s|$)/.test(command ?? "") ? "execute_code" : computerUse
      ? "Computer control"
      : stringValue(value, ["title", "toolName", "tool_name"])
      ?? stringValue(nested, ["title", "name"])
      ?? "Tool approval",
    512,
  );
  const description = boundedText(
    computerUse
      ? actionTitle
        ? `Allow Hermes to ${actionTitle.toLowerCase()} on this device?`
        : "Allow Hermes to control this computer for this step?"
      : stringValue(value, ["description", "message", "reason"])
      ?? stringValue(record(nested?.rawInput), ["description"])
      ?? "The agent requested permission to use a tool.",
    16 * 1024,
  );
  return {
    toolCallId,
    approvalSubjectDigest: candidateDigest && /^[a-f0-9]{64}$/.test(candidateDigest)
      ? candidateDigest
      : undefined,
    title,
    description,
    command: command ? boundedText(command, 64 * 1024) : null,
    allowSession: !computerUse && offersOption(value, "allow_session"),
    allowAlways: !computerUse && offersOption(value, "allow_always"),
  };
}

function offersOption(value: Record<string, unknown> | undefined, optionId: string): boolean {
  return Array.isArray(value?.options) && value.options.some(option => record(option)?.optionId === optionId);
}

function isHermesComputerUsePermission(
  value: Record<string, unknown> | undefined,
  nested: Record<string, unknown> | undefined,
): boolean {
  // execute_code's script may mention computer_use, but its outer native gate
  // has its own offered scopes. Protected computer inputs still gate separately.
  if (/^execute_code(?:\s|$)/.test(stringValue(record(nested?.rawInput), ["command"]) ?? "")) return false;
  const candidates = [
    stringValue(value, ["feature", "capability", "toolName", "tool_name", "title", "name"]),
    stringValue(nested, ["feature", "capability", "toolName", "tool_name", "title", "name"]),
    stringValue(record(nested?.rawInput), ["command"]),
  ].filter((candidate): candidate is string => Boolean(candidate));
  return candidates.some((candidate) => /(^|[\s_.:/-])computer([\s_.:/-]|$)/i.test(candidate));
}

const HERMES_COMPUTER_ACTION_TITLES: Record<string, string> = {
  capture: "Capture screen",
  click: "Click",
  double_click: "Double click",
  right_click: "Right click",
  middle_click: "Middle click",
  drag: "Drag",
  scroll: "Scroll",
  type: "Type text",
  key: "Press keys",
  set_value: "Set value",
  focus_app: "Focus app",
  wait: "Wait",
  list_apps: "List apps",
  list_windows: "List windows",
};

function safeHermesToolTitle(value: Record<string, unknown>, nested: Record<string, unknown> | undefined): string {
  const title = stringValue(value, ["title", "toolName", "tool_name", "name"])
    ?? stringValue(nested, ["title", "name"])
    ?? "Tool";
  if (title !== "computer_use") return title;
  const action = stringValue(record(value.rawInput), ["action"]);
  const actionTitle = action && Object.hasOwn(HERMES_COMPUTER_ACTION_TITLES, action)
    ? HERMES_COMPUTER_ACTION_TITLES[action]
    : undefined;
  return actionTitle ? `Computer · ${actionTitle}` : "Computer use";
}

function settleTranscriptText(parts: CanonicalConversationPart[], messageId: string, sequence: number, streamed: string, finalText: string): CanonicalConversationPart[] {
  // Hermes may send a final remainder, or an authoritative reply that differs
  // from its deltas. Preserve the observed order when the two agree.
  const preserving = finalText.startsWith(streamed) && parts.filter(part => part.kind === "text").map(part => part.text).join("") === streamed;
  const settled: CanonicalConversationPart[] = preserving
    ? [...parts]
    : parts.filter(part => part.kind !== "text").slice(0, 511).map((part, ordinal) => ({ ...part, ordinal }));
  appendTranscriptText(settled, messageId, sequence, preserving ? finalText.slice(streamed.length) : finalText);
  return settled.map(part => part.kind === "text" || part.kind === "reasoning" ? { ...part, status: "final" } : part);
}

/**
 * Hermes' steer frame, as Hermes writes it or as Assistant's plugin relabels it in a teammate's reply. A reply
 * that reproduces it answered Hermes' delivery wrapper instead of the brief.
 */
const HERMES_STEER_FRAME = /\[(?:quoted )?\/?OUT-OF-BAND USER MESSAGE/iu;

function echoesHermesFrame(text: string): boolean {
  return HERMES_STEER_FRAME.test(text);
}

/** How a reply shows Hermes' note: what happened, and for a compaction, how much context it freed. */
export function turnNoticeLabel(notice: HarnessTurnNotice): string {
  if (notice.notice === "memory") {
    const text = notice.text.replace(/^\p{Extended_Pictographic}\uFE0F?\s*/u, "").replace(/^Self-improvement review:\s*/iu, "").trim();
    return boundedText(text || "Memory updated", 512);
  }
  const tokens = (count: number) => count >= 1000 ? `${Math.round(count / 1000)}K` : String(count);
  const action = notice.kind === "prune_tool_results" ? "Old tool results trimmed" : "Context compacted";
  return notice.beforeTokens !== null && notice.afterTokens !== null
    ? `${action} · ${tokens(notice.beforeTokens)} → ${tokens(notice.afterTokens)} tokens`
    : action;
}

function noticePart(messageId: string, ordinal: number, statusLabel: string): CanonicalConversationPart {
  return { kind: "status", partId: globalThis.crypto.randomUUID(), messageId, ordinal, status: "final", statusLabel };
}

function safeDurableParts(
  event: HarnessEvent,
  messageId: string,
  ordinal: number,
): CanonicalConversationPart[] {
  if (event.kind !== "tool" && event.kind !== "session") return [];
  const value = record(event.payload);
  if (!value) return [];
  const kind = stringValue(value, ["kind", "type", "updateType", "update_type"])?.toLowerCase();
  const url = safeUrl(stringValue(value, ["url", "uri"]));
  if ((kind?.includes("source") || url) && url) {
    return [{
      kind: "source",
      partId: boundedId(
        stringValue(value, ["partId", "part_id", "sourceId", "source_id"])
          ?? globalThis.crypto.randomUUID(),
      ),
      messageId,
      ordinal,
      status: "final",
      sourceId: boundedId(
        stringValue(value, ["sourceId", "source_id", "id"]) ?? url,
      ),
      title: boundedText(stringValue(value, ["title", "name"]) ?? "Source", 512),
      url: boundedText(url, 4_096),
      snippet: nullableBoundedText(stringValue(value, ["snippet", "description"]), 8 * 1024),
    }];
  }
  if (event.kind !== "tool") return [];
  const nested = record(value.toolCall) ?? record(value.tool_call);
  const toolCallId = boundedId(
    stringValue(value, ["toolCallId", "tool_call_id", "id"])
      ?? stringValue(nested, ["id", "toolCallId", "tool_call_id"])
      ?? globalThis.crypto.randomUUID(),
  );
  return [{
    kind: "tool",
    partId: boundedId(stringValue(value, ["partId", "part_id"]) ?? `tool-${toolCallId}`),
    messageId,
    ordinal,
    status: toolPartStatus(value),
    toolCallId,
    toolId: boundedId(
      stringValue(value, ["toolId", "tool_id", "toolName", "tool_name", "name"])
        ?? stringValue(nested, ["toolId", "tool_id", "name"])
        ?? /^([a-z][a-z0-9_]*)(?::|$)/.exec(stringValue(value, ["title"]) ?? "")?.[1]
        ?? "tool",
    ),
    title: boundedText(safeHermesToolTitle(value, nested), 512),
    toolStatus: toolStatus(value),
    summary: nullableBoundedText(
      stringValue(value, ["summary", "message", "description"]),
      8 * 1024,
    ),
    inputText: nullableBoundedText(stringValue(value, ["inputText"]), 64 * 1024),
    resultText: safeToolResultText(value),
    resultImages: safeToolResultImages(value.resultImages),
    resultReports: safeToolResultReports(value.resultReports),
    providerId: nullableBoundedId(stringValue(value, ["providerId", "provider_id"])),
    fabricAuditId: nullableBoundedId(
      stringValue(value, ["fabricAuditId", "fabric_audit_id", "auditId", "audit_id"]),
    ),
  }];
}

function safeToolResultReports(value: unknown) {
  if (!Array.isArray(value) || value.length > 8) return undefined;
  const reports = markdownReportSchema.array().safeParse(value);
  return reports.success && reports.data.length ? reports.data : undefined;
}

function safeToolResultImages(value: unknown) {
  if (!Array.isArray(value) || value.length > 16) return undefined;
  const images = toolResultImageSchema.array().safeParse(value);
  if (!images.success || images.data.reduce((total, image) => total + image.byteLength, 0) > 16 * 1024 * 1024) {
    return undefined;
  }
  return images.data.length ? images.data : undefined;
}

function safeToolResultText(value: Record<string, unknown>): string | null {
  // ACP completion content is the harness's display-safe result. Do not persist
  // rawOutput, rawInput, or arbitrary result objects (which may contain secrets
  // or binary computer-use captures).
  const blocks = Array.isArray(value.content) ? value.content : [];
  const text = blocks.flatMap((block) => {
    const item = record(block);
    const content = record(item?.content) ?? item;
    return content?.type === "text" && typeof content.text === "string"
      ? [content.text]
      : [];
  }).join("\n\n");
  const result = text || (typeof value.result === "string" ? value.result : "");
  if (/[_'\"]multimodal|data:image\/|base64,|shareable screenshot saved to/i.test(result)) {
    const capture = /capture mode=\w+\s+(\d+)x(\d+)\s+app=([^\s]+)\s+window=['\"]([^'\"]+)/i.exec(result);
    return capture ? `Captured ${capture[4]} · ${capture[1]} × ${capture[2]}` : "Image captured";
  }
  if (unavailableComputerCapture(result)) {
    return boundedText(`${UNAVAILABLE_COMPUTER_CAPTURE}\n\n${result}`, 64 * 1024);
  }
  return result.trim() ? boundedText(result, 64 * 1024) : null;
}

function toolStatus(value: Record<string, unknown>): Extract<
  CanonicalConversationPart,
  { kind: "tool" }
>["toolStatus"] {
  const status = stringValue(value, ["toolStatus", "tool_status", "status"])?.toLowerCase();
  if (!status && stringValue(value, ["sessionUpdate", "session_update"]) === "tool_call") {
    return "running";
  }
  if (status === "running" || status === "in_progress") return "running";
  if (status === "approval_required" || status === "approval-required") {
    return "approval_required";
  }
  if (status === "succeeded" || status === "success" || status === "complete" || status === "completed") {
    return unavailableComputerCapture(safeToolResultText(value)) ? "failed" : "succeeded";
  }
  if (status === "failed" || status === "error") return "failed";
  if (status === "cancelled" || status === "canceled") return "cancelled";
  return "pending";
}

function mergeToolPart(
  previous: Extract<CanonicalConversationPart, { kind: "tool" }>,
  update: Extract<CanonicalConversationPart, { kind: "tool" }>,
): Extract<CanonicalConversationPart, { kind: "tool" }> {
  return {
    ...update,
    inputText: update.inputText ?? previous.inputText,
    ordinal: previous.ordinal,
    toolId: update.toolId === "tool" ? previous.toolId : update.toolId,
    title: update.title === "Tool" ? previous.title : update.title,
    summary: update.summary ?? previous.summary,
    resultText: update.resultText ?? previous.resultText,
    resultImages: update.resultImages ?? previous.resultImages,
    resultReports: update.resultReports ?? previous.resultReports,
    providerId: update.providerId ?? previous.providerId,
    fabricAuditId: update.fabricAuditId ?? previous.fabricAuditId,
  };
}

function toolPartStatus(
  value: Record<string, unknown>,
): CanonicalConversationPart["status"] {
  const status = toolStatus(value);
  if (status === "failed") return "error";
  if (status === "cancelled") return "cancelled";
  if (status === "succeeded") return "final";
  return "pending";
}

function nullableBoundedText(value: string | undefined, maximum: number): string | null {
  return value ? boundedText(value, maximum) : null;
}

function nullableBoundedId(value: string | undefined): string | null {
  return value ? boundedId(value) : null;
}

function safeUrl(value: string | undefined): string | undefined {
  if (!value || value.length > 4_096) return undefined;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:"
      ? parsed.toString()
      : undefined;
  } catch {
    return undefined;
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function stringValue(
  value: Record<string, unknown> | undefined,
  keys: string[],
): string | undefined {
  for (const key of keys) {
    const candidate = value?.[key];
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
  }
  return undefined;
}

function boundedId(value: string): string {
  const bounded = [...value.trim()].slice(0, 128).join("");
  return bounded || globalThis.crypto.randomUUID();
}

function boundedText(value: string, maximum: number): string {
  return [...value].slice(0, maximum).join("");
}

function isAbort(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}
