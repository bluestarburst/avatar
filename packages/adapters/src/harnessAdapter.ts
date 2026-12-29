export type SessionId = string;

/** The native companion adapter refused before handing the prompt to Hermes. */
export class CompanionGatewayUnavailableError extends Error {
  constructor() {
    super("The Hermes Gateway for this profile is unavailable. The prompt did not reach the model.");
    this.name = "CompanionGatewayUnavailableError";
  }
}

/** An admitted turn may still exist; this is observation failure, not execution failure. */
export class HarnessOutcomeUnknownError extends Error {
  constructor() {
    super("The assistant's response could not be confirmed. It was not resubmitted.");
    this.name = "HarnessOutcomeUnknownError";
  }
}

/** A terminal human receipt confirmed by the qualified native adapter. */
export class HarnessNativeHumanOutcomeError extends Error {
  constructor(readonly outcome: "cancelled" | "failed") {
    super(outcome === "cancelled" ? "Hermes cancelled this conversation turn." : "Hermes did not complete this conversation turn.");
    this.name = outcome === "cancelled" ? "AbortError" : "HarnessNativeHumanOutcomeError";
  }
}

export interface PersonaSnapshot {
  exists: boolean;
  content: string;
  revision: string;
  capability: { version: 1; conflictScope: "assistant_actor"; maxBytes: 65536 };
}
export interface PersonaControlResult {
  status: "ok" | "conflict" | "invalid" | "unavailable" | "unsupported";
  activation: "new_sessions";
  conflictScope: "assistant_actor";
  snapshot?: PersonaSnapshot;
  changed?: boolean;
  backupRevision?: string | null;
}

export interface HarnessStatus {
  ready: boolean;
  installed: boolean;
  version?: string;
  message: string;
  missingSetup: string[];
}

export interface HarnessMetadata {
  id: string;
  name: string;
  version?: string;
  hosting: "desktop";
  capabilities: {
    sessions: boolean;
    sessionLoad: boolean;
    streaming: boolean;
    cancellation: boolean;
    permissions: boolean;
    toolBroker: boolean;
    crashRecovery: boolean;
    contextCompression?: boolean;
    memory?: boolean;
  };
}

export interface HarnessSession {
  sessionId: SessionId;
  title?: string;
  updatedAt?: string;
  metadata?: Record<string, unknown>;
}

export interface HarnessDiagnostics {
  healthy: boolean;
  running: boolean;
  recoverable: boolean;
  details: Record<string, unknown>;
}

export interface ToolBrokerConfiguration {
  kind: "stdio";
  command: string;
  args: string[];
  environmentSecretRefs?: Record<string, string>;
}

export interface SessionOptions {
  cwd?: string;
  metadata?: Record<string, unknown>;
}

export interface HarnessInput {
  conversationId?: string;
  /** Trusted canonical-persona context; absent for worker conversations. */
  assistantContext?: import("@assistant/core/conversation").AssistantTaskContext;
  text: string;
  requestId: string;
  /**
   * Per-conversation model chosen in the composer, already accepted against
   * this host's own Hermes catalog. Absent means the profile's role model.
   */
  modelOverride?: import("@assistant/core/harness-fleet").HermesModelReference;
}

export interface CompanionConfiguration {
  version: 1;
  enabled: boolean;
  managerMode?: boolean;
  companionModel: string;
  workerModel: string;
  relationshipSummary?: string;
  checkIns: { enabled: boolean; timezone?: string; startHour?: number; endHour?: number };
}

export type CompanionStatus = Partial<CompanionConfiguration> & {
  status: "ok" | "busy" | "unsupported" | "unavailable";
  models?: import("@assistant/core/harness-fleet").AssistantTeamConfiguration;
  capability?: { version: 1; profileMessaging: boolean; isolatedModels: boolean; localWorkerOnly: boolean; nativeConversation?: 1 };
};

/** Background turns already owned by Hermes; subscribing never executes them. */
/** Hermes' note about a turn: it compacted the conversation, or its memory review saved something. */
export type HarnessTurnNotice =
  | { requestId: string; sessionId: SessionId; notice: "compaction"; kind: string | null; reason: string | null;
      beforeTokens: number | null; afterTokens: number | null }
  | { requestId: string; sessionId: SessionId; notice: "memory"; text: string };

export interface HarnessBackgroundTurn {
  version: 1;
  phase: "offered" | "started" | "finished";
  role: "worker";
  /** Native owner verified the original durable delivery and product admission. */
  recovery?: "native_delivery_v1";
  deliveryId: string;
  sessionId: string;
  requestId: string;
  sourceSessionId: string;
  sourceConversationId: string;
  sourceRunId: string;
  brief: string;
  nativeTaskId?: string;
  nativeRunId?: number;
  /** Stock Hermes goal identity; mutually exclusive with a Kanban claim. */
  nativeGoal?: { version: 1; sessionId: string; createdAt: number };
  profileId?: string;
  goalDeliveryId?: string;
  conversationId?: string;
  runId?: string;
  status?: "settled" | "failed" | "cancelled" | "ambiguous" | "paused";
  text?: string;
  event?: HarnessEvent;
}

/** Durable Hermes bookkeeping, independent of an interactive prompt stream. */
export interface HarnessCompletion {
  version: 1;
  deliveryId: string;
  rowId: number;
  sessionId: SessionId;
  targetSessionId: SessionId;
  text: string;
  noticeId?: string;
  chatResult?: { conversationId: string };
  workerResult?: { deliveryId: string; taskConversationId: string; taskRunId: string;
    sourceConversationId: string; sourceRunId: string; sourceSessionId: string };
}

export interface PermissionDecision {
  outcome: "selected" | "cancelled";
  optionId?: string;
}

export interface ReplyMetrics {
  tokensPerSecond?: number;
  outputTokens?: number;
  inputTokens?: number;
  durationMs?: number;
  decodeDurationMs?: number;
}

export type HarnessEvent =
  | { kind: "install"; step: string; status: "info" | "success" | "error"; message: string }
  | { kind: "message" | "thought"; requestId: string; sessionId: SessionId; text: string; payload?: unknown }
  | { kind: "tool" | "session"; requestId: string; sessionId: SessionId; payload: unknown }
  | { kind: "screen"; requestId: string; sessionId: SessionId; dataUrl: string; captureId: string;
      toolCallId?: string;
      resultImage?: { assetId: string; mimeType: "image/png" | "image/jpeg" | "image/webp"; byteLength: number } }
  | { kind: "permission"; requestId: string; sessionId: SessionId; permissionRequestId: string; payload: unknown }
  | {
    kind: "compaction";
    requestId: string;
    sessionId: SessionId;
    payload: {
      sourceFromCursor?: string;
      sourceThroughCursor?: string;
      sourceDigest?: string;
      continuationSessionId?: string;
      metadata?: Record<string, unknown>;
    };
  }
  | { kind: "complete"; requestId: string; sessionId: SessionId; text: string; nativeHumanOutcome?: boolean; metrics?: ReplyMetrics };

export interface HermesBotChatHistory {
  workers: {
    deliveryId: string;
    profileId: string;
    status: "queued" | "claimed" | "settled" | "failed" | "cancelled" | "ambiguous";
    brief: string;
    text: string;
    tools: { id: string; name: string; input: string; result: string | null }[];
    /** The worker that asked this one; absent for the Conversation's own. Listed after it. */
    parentDeliveryId?: string;
  }[];
  continuations: { id: string; text: string; resultReports?: import("@assistant/core/conversation").MarkdownReport[] }[];
  pending: boolean;
  /** Hermes' newest admission in the session's lineage: the watermark a new binding records. */
  headSeq: number;
}

/** A dangerous action a teammate's Hermes gateway holds until the owner answers. */
export interface TeammateApproval {
  deliveryId: string;
  permissionRequestId: string;
  title: string;
  description: string;
  command: string | null;
  allowSession: boolean;
  allowAlways: boolean;
}

export interface HarnessAdapter {
  /** What the teammates working on these handoffs wait for. Answered through `respondToPermission`. */
  readTeammateApprovals?(deliveries: readonly { deliveryId: string; profileId: string }[]): Promise<TeammateApproval[]>;
  /** Only work admitted after `afterSeq` (the binding's watermark) is returned. */
  readBotChatHistory?(sessionId: string, afterSeq?: number): Promise<HermesBotChatHistory | undefined>;
  readonly metadata: HarnessMetadata;
  doctor(): Promise<HarnessStatus>;
  diagnostics(): Promise<HarnessDiagnostics>;
  install(signal: AbortSignal): AsyncIterable<HarnessEvent>;
  start(): Promise<void>;
  recover(): Promise<void>;
  configureToolBroker(configuration: ToolBrokerConfiguration): Promise<void>;
  listSessions(): Promise<HarnessSession[]>;
  createSession(options: SessionOptions): Promise<SessionId>;
  loadSession(sessionId: SessionId, options?: Pick<SessionOptions, "cwd">): Promise<HarnessSession>;
  prompt(sessionId: SessionId, input: HarnessInput, signal: AbortSignal): AsyncIterable<HarnessEvent>;
  /** Observe only an already admitted original human request; never submit or resume it. */
  observeHumanTurn?(sessionId: SessionId, identity: { requestId: string; conversationId: string }, signal: AbortSignal): AsyncIterable<HarnessEvent>;
  cancel(requestId: string, context?: { sessionId: SessionId; conversationId: string }): Promise<void | { nativeHumanOutcome: true }>;
  respondToPermission(requestId: string, decision: PermissionDecision): Promise<void>;
  subscribeCompletions?(listener: (completion: HarnessCompletion) => void | Promise<void>): Promise<() => void>;
  /** Release a native pending projection only after its transcript commit. */
  acknowledgeCompletion?(completion: HarnessCompletion): Promise<void>;
  companionStatus?(): Promise<CompanionStatus>;
  configureCompanion?(configuration: CompanionConfiguration): Promise<CompanionStatus>;
  manageModels?(command: import("./hermes/managementAdapter.js").HermesModelsCommand): Promise<import("./hermes/managementAdapter.js").HermesModelsResult>;
  resolveCompanionSession?(options: SessionOptions): Promise<SessionId | undefined>;
  subscribeBackgroundTurns?(listener: (turn: HarnessBackgroundTurn) => void | Promise<void>): Promise<() => void>;
  /** Hermes' compaction and memory-review notes; a review can report after its turn settled. */
  subscribeTurnNotices?(listener: (notice: HarnessTurnNotice) => void | Promise<void>): Promise<() => void>;
  admitBackgroundTurn?(turn: Pick<HarnessBackgroundTurn, "deliveryId" | "sourceSessionId"> & { conversationId: string; runId: string }): Promise<void>;
  /** Release a native result to the companion only after its product task is committed. */
  acknowledgeBackgroundResult?(turn: Pick<HarnessBackgroundTurn, "deliveryId" | "sourceSessionId"> & { conversationId: string; runId: string }): Promise<void>;
  memoryStatus?(): Promise<MemoryProviderStatus>;
  controlMemory?(request: MemoryControlRequest): Promise<MemoryControlResult>;
  readPersona?(): Promise<PersonaControlResult>;
  replacePersona?(request: { content: string; expectedRevision: string }): Promise<PersonaControlResult>;
  stop(): Promise<void>;
}
import type {
  MemoryControlRequest,
  MemoryControlResult,
  MemoryProviderStatus,
} from "@assistant/core/conversation";
