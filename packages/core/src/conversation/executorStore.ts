/**
 * What an executing computer keeps for itself: which runs it has taken and how
 * they ended, and Hermes' session mapping, lineage, compaction checkpoints and
 * memory status. None of it is history: prompts,
 * replies, run states and approvals live in the replicated log.
 */
import { conversationRunSummarySchema, type ConversationRunSummary } from "./workspaceProtocol.js";
import type { CompactionCheckpoint, HarnessSessionLineageEntry } from "./assistantIdentity.js";
import type { MemoryProviderStatus } from "./memoryContract.js";

export interface ConversationWorkspaceMetadata {
  schemaVersion: number;
  hostEpoch: string;
  hostDeviceId: string;
}

/**
 * Closed, presentation-safe failure taxonomy for executor operations. Callers
 * branch only on `code`; neither `message` nor `cause` is safe to reflect
 * across the conversation protocol.
 */
export type ConversationWorkspaceRepositoryErrorCode =
  | "invalid_request"
  | "unauthorized"
  | "not_found"
  | "conflict"
  | "assistant_busy"
  | "stale_host_epoch"
  | "storage_full";

export class ConversationWorkspaceRepositoryError extends Error {
  constructor(
    readonly code: ConversationWorkspaceRepositoryErrorCode,
    diagnostic?: string,
    options?: { cause?: unknown },
  ) {
    super(diagnostic ?? `Conversation workspace operation failed (${code}).`, options);
    this.name = "ConversationWorkspaceRepositoryError";
  }
}

/** A turn accepted from the log, ready to run. */
export interface CommitPromptInput {
  commandId: string;
  subjectDigest: string;
  conversationId: string;
  senderDeviceId: string;
  userMessageId: string;
  assistantMessageId: string;
  runId: string;
  text: string;
  harnessKind: "hermes" | "openclaw";
  createdAtMs: number;
}

export interface AdmitRunInput {
  conversationId: string;
  runId: string;
  userMessageId: string;
  assistantMessageId: string;
  requestedByDeviceId: string;
  harnessKind: "hermes" | "openclaw";
  createdAtMs: number;
}

export interface StartRunInput {
  conversationId: string;
  runId: string;
  adapterId: string;
  harnessSessionId: string;
  startedAtMs: number;
}

export interface FinishRunInput {
  conversationId: string;
  runId: string;
  state: "complete" | "cancelled" | "error" | "interrupted";
  completedAtMs: number;
  errorCode?: string;
  errorMessage?: string;
  /** Observation of an existing Hermes delivery; never admission to execute it. */
  recoveredOwner?: { adapterId: string; harnessSessionId: string };
  /** Qualified native human receipt/unknown outcome; stop intent is not a terminal receipt. */
  nativeHumanOutcome?: boolean;
}

export interface FinishRunResult {
  duplicate: boolean;
  run: ConversationRunSummary;
  /** A stop was asked for and Hermes reported no outcome of its own: late prose is dropped. */
  cancellationWins: boolean;
}

export interface CancelRunInput {
  conversationId: string;
  runId: string;
  reason?: string;
  cancelledAtMs: number;
}

export interface NativeHumanObservation {
  run: ConversationRunSummary;
  owner: { adapterId: string; harnessSessionId: string };
}

export type HarnessSessionState = "active" | "recovering" | "unavailable" | "retired";

export interface HarnessSessionRecord {
  conversationId: string;
  adapterId: string;
  harnessKind: "hermes" | "openclaw";
  harnessSessionId: string;
  cwd?: string;
  state: HarnessSessionState;
  updatedAt: string;
  /**
   * Hermes' admission head when this binding was made. Worker results at or below it belong to
   * whatever used the session before this conversation and are never projected into it.
   */
  botHistoryAfterSeq?: number;
}

export type SaveHarnessSessionInput = Omit<HarnessSessionRecord, "updatedAt"> & { updatedAtMs: number };
export interface SaveHarnessLineageInput { entry: HarnessSessionLineageEntry }
export interface SaveCompactionCheckpointInput { checkpoint: CompactionCheckpoint }
export interface SaveMemoryProviderStatusInput { logicalAssistantId: string; status: MemoryProviderStatus }

export interface ExecutorStore {
  initialize(hostDeviceId: string): Promise<ConversationWorkspaceMetadata>;
  admitRun(input: AdmitRunInput): Promise<{ duplicate: boolean; run: ConversationRunSummary }>;
  startRun(input: StartRunInput): Promise<ConversationRunSummary>;
  finishRun(input: FinishRunInput): Promise<FinishRunResult>;
  cancelRun(input: CancelRunInput): Promise<{ duplicate: boolean; run: ConversationRunSummary }>;
  getRun(runId: string): Promise<ConversationRunSummary | undefined>;
  listRecoverableRuns(): Promise<ConversationRunSummary[]>;
  listNativeHumanObservations(): Promise<NativeHumanObservation[]>;
  saveHarnessSession(input: SaveHarnessSessionInput): Promise<HarnessSessionRecord>;
  getHarnessSession(conversationId: string, adapterId: string): Promise<HarnessSessionRecord | undefined>;
  listHarnessSessions(adapterId: string): Promise<HarnessSessionRecord[]>;
  saveHarnessLineage(input: SaveHarnessLineageInput): Promise<HarnessSessionLineageEntry>;
  listHarnessLineage(logicalAssistantId: string): Promise<HarnessSessionLineageEntry[]>;
  saveCompactionCheckpoint(input: SaveCompactionCheckpointInput): Promise<CompactionCheckpoint>;
  listCompactionCheckpoints(logicalAssistantId: string): Promise<CompactionCheckpoint[]>;
  saveMemoryProviderStatus(input: SaveMemoryProviderStatusInput): Promise<MemoryProviderStatus>;
  getMemoryProviderStatus(logicalAssistantId: string): Promise<MemoryProviderStatus | undefined>;
}

const TERMINAL = ["complete", "cancelled", "error", "interrupted"];

function isCompanionSession(owner: { harnessSessionId: string } | undefined): boolean {
  return Boolean(owner?.harnessSessionId.startsWith("companion:") && owner.harnessSessionId.length > 10);
}

function conflictingStable(existing: unknown, next: unknown, what: string): void {
  if (existing !== undefined && JSON.stringify(existing) !== JSON.stringify(next)) {
    throw new ConversationWorkspaceRepositoryError("conflict", `${what} was reused with different content.`);
  }
}

export class InMemoryExecutorStore implements ExecutorStore {
  private metadata?: ConversationWorkspaceMetadata;
  private readonly runs = new Map<string, ConversationRunSummary>();
  private readonly owners = new Map<string, { adapterId: string; harnessSessionId: string }>();
  private readonly sessions = new Map<string, HarnessSessionRecord>();
  private readonly lineage = new Map<string, HarnessSessionLineageEntry>();
  private readonly checkpoints = new Map<string, CompactionCheckpoint>();
  private readonly memory = new Map<string, MemoryProviderStatus>();

  async initialize(hostDeviceId: string): Promise<ConversationWorkspaceMetadata> {
    if (!hostDeviceId.trim()) throw new ConversationWorkspaceRepositoryError("invalid_request", "A host device id is required.");
    if (this.metadata && this.metadata.hostDeviceId !== hostDeviceId) {
      throw new ConversationWorkspaceRepositoryError("stale_host_epoch", "Workspace host changed without an explicit host migration.");
    }
    this.metadata ??= { schemaVersion: 3, hostEpoch: globalThis.crypto.randomUUID(), hostDeviceId };
    return { ...this.metadata };
  }

  async admitRun(input: AdmitRunInput): Promise<{ duplicate: boolean; run: ConversationRunSummary }> {
    const existing = this.runs.get(input.runId);
    if (existing) {
      if (existing.conversationId !== input.conversationId || existing.userMessageId !== input.userMessageId) {
        throw new ConversationWorkspaceRepositoryError("conflict", "Run id was reused with different content.");
      }
      return { duplicate: true, run: { ...existing } };
    }
    const run = conversationRunSummarySchema.parse({
      runId: input.runId, conversationId: input.conversationId, userMessageId: input.userMessageId,
      assistantMessageId: input.assistantMessageId, requestedByDeviceId: input.requestedByDeviceId,
      harnessKind: input.harnessKind, state: "queued", startedAt: null, finishedAt: null, errorCode: null, errorMessage: null,
    });
    this.runs.set(run.runId, run);
    return { duplicate: false, run: { ...run } };
  }

  async startRun(input: StartRunInput): Promise<ConversationRunSummary> {
    const run = this.require(input.conversationId, input.runId);
    if (run.state === "running") return { ...run };
    if (run.state !== "queued") throw new Error("Only a queued run can start.");
    if ([...this.runs.values()].some(other => other.conversationId === input.conversationId
      && (other.state === "running" || other.state === "cancelling"))) {
      throw new Error("Another run is already active in this conversation.");
    }
    this.owners.set(input.runId, { adapterId: input.adapterId, harnessSessionId: input.harnessSessionId });
    return this.put({ ...run, state: "running", startedAt: new Date(input.startedAtMs).toISOString() });
  }

  async finishRun(input: FinishRunInput): Promise<FinishRunResult> {
    const run = this.require(input.conversationId, input.runId);
    const owner = this.owners.get(input.runId);
    const nativeRecovery = Boolean(input.nativeHumanOutcome && run.harnessKind === "hermes" && isCompanionSession(owner));
    if (input.recoveredOwner) {
      const workerRecovery = /^bot:[a-f0-9]{32,64}$/.test(input.runId) && input.conversationId.includes(":task:");
      if (run.harnessKind !== "hermes" || !(workerRecovery || nativeRecovery)
        || !owner || owner.adapterId !== input.recoveredOwner.adapterId
        || owner.harnessSessionId !== input.recoveredOwner.harnessSessionId) {
        throw new Error("Recovered result does not own the original Hermes run.");
      }
    }
    const reconcilesInterruption = Boolean(input.recoveredOwner && run.state === "interrupted"
      && (nativeRecovery ? input.state !== "interrupted" && ["host_restart", "native_human_outcome"].includes(run.errorCode ?? "")
        : ["host_restart", "worker_paused"].includes(run.errorCode ?? "")));
    if (TERMINAL.includes(run.state) && !reconcilesInterruption) {
      return { duplicate: true, run: { ...run }, cancellationWins: false };
    }
    if (input.nativeHumanOutcome && (run.harnessKind !== "hermes" || !isCompanionSession(owner))) {
      throw new Error("Native human outcome does not own this companion run.");
    }
    // A native committed or unknown outcome outranks unconfirmed stop intent.
    const cancellationWins = run.state === "cancelling" && !input.nativeHumanOutcome;
    const finished = this.put({
      ...run,
      state: cancellationWins ? "cancelled" : input.state,
      finishedAt: new Date(input.completedAtMs).toISOString(),
      errorCode: cancellationWins ? null : input.errorCode ?? null,
      errorMessage: cancellationWins ? run.errorMessage : input.errorMessage ?? null,
    });
    return { duplicate: false, run: finished, cancellationWins };
  }

  async cancelRun(input: CancelRunInput): Promise<{ duplicate: boolean; run: ConversationRunSummary }> {
    if (input.reason !== undefined && input.reason.length > 1_024) throw new Error("Cancellation reason exceeds the size limit.");
    const run = this.require(input.conversationId, input.runId);
    if (run.state === "cancelling" || run.state === "cancelled") return { duplicate: true, run: { ...run } };
    const nativeInterruption = run.state === "interrupted" && run.harnessKind === "hermes"
      && isCompanionSession(this.owners.get(input.runId)) && ["host_restart", "native_human_outcome"].includes(run.errorCode ?? "");
    if (run.state === "complete" || run.state === "error" || (run.state === "interrupted" && !nativeInterruption)) {
      throw new Error("Run is already terminal and was not cancelled.");
    }
    const errorMessage = input.reason?.trim() || null;
    return { duplicate: false, run: this.put(run.state === "queued"
      ? { ...run, state: "cancelled", finishedAt: new Date(input.cancelledAtMs).toISOString(), errorCode: null, errorMessage }
      : { ...run, state: "cancelling", errorCode: nativeInterruption ? run.errorCode : null, errorMessage }) };
  }

  async getRun(runId: string): Promise<ConversationRunSummary | undefined> {
    const run = this.runs.get(runId);
    return run && { ...run };
  }

  async listRecoverableRuns(): Promise<ConversationRunSummary[]> {
    return [...this.runs.values()].filter(run => run.state === "queued" || run.state === "running" || run.state === "cancelling")
      .map(run => ({ ...run }));
  }

  async listNativeHumanObservations(): Promise<NativeHumanObservation[]> {
    return [...this.runs.values()].flatMap(run => {
      const owner = this.owners.get(run.runId);
      return run.harnessKind === "hermes" && owner && isCompanionSession(owner)
        && (run.state === "running" || run.state === "cancelling"
          || (run.state === "interrupted" && ["host_restart", "native_human_outcome"].includes(run.errorCode ?? "")))
        ? [{ run: { ...run }, owner: { ...owner } }] : [];
    });
  }

  async saveHarnessSession(input: SaveHarnessSessionInput): Promise<HarnessSessionRecord> {
    const key = JSON.stringify([input.conversationId, input.adapterId]);
    const { updatedAtMs, cwd, botHistoryAfterSeq, ...rest } = input;
    const previous = this.sessions.get(key);
    // A watermark only describes the session it was read from.
    const watermark = botHistoryAfterSeq
      ?? (previous?.harnessSessionId === input.harnessSessionId ? previous.botHistoryAfterSeq : undefined);
    const record: HarnessSessionRecord = { ...rest, cwd: cwd ?? previous?.cwd, updatedAt: new Date(updatedAtMs).toISOString(),
      ...(watermark === undefined ? {} : { botHistoryAfterSeq: watermark }) };
    this.sessions.set(key, record);
    return { ...record };
  }

  async getHarnessSession(conversationId: string, adapterId: string): Promise<HarnessSessionRecord | undefined> {
    const record = this.sessions.get(JSON.stringify([conversationId, adapterId]));
    return record && { ...record };
  }

  async listHarnessSessions(adapterId: string): Promise<HarnessSessionRecord[]> {
    return [...this.sessions.values()].filter(record => record.adapterId === adapterId).map(record => ({ ...record }));
  }

  async saveHarnessLineage({ entry }: SaveHarnessLineageInput): Promise<HarnessSessionLineageEntry> {
    conflictingStable(this.lineage.get(entry.lineageEntryId), entry, "Harness lineage id");
    this.lineage.set(entry.lineageEntryId, structuredClone(entry));
    return structuredClone(entry);
  }

  async listHarnessLineage(logicalAssistantId: string): Promise<HarnessSessionLineageEntry[]> {
    return structuredClone([...this.lineage.values()].filter(entry => entry.logicalAssistantId === logicalAssistantId)
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.lineageEntryId.localeCompare(right.lineageEntryId)));
  }

  async saveCompactionCheckpoint({ checkpoint }: SaveCompactionCheckpointInput): Promise<CompactionCheckpoint> {
    conflictingStable(this.checkpoints.get(checkpoint.checkpointId), checkpoint, "Compaction checkpoint id");
    this.checkpoints.set(checkpoint.checkpointId, structuredClone(checkpoint));
    return structuredClone(checkpoint);
  }

  async listCompactionCheckpoints(logicalAssistantId: string): Promise<CompactionCheckpoint[]> {
    return structuredClone([...this.checkpoints.values()].filter(entry => entry.logicalAssistantId === logicalAssistantId)
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.checkpointId.localeCompare(right.checkpointId)));
  }

  async saveMemoryProviderStatus({ logicalAssistantId, status }: SaveMemoryProviderStatusInput): Promise<MemoryProviderStatus> {
    this.memory.set(logicalAssistantId, structuredClone(status));
    return structuredClone(status);
  }

  async getMemoryProviderStatus(logicalAssistantId: string): Promise<MemoryProviderStatus | undefined> {
    const status = this.memory.get(logicalAssistantId);
    return status && structuredClone(status);
  }

  private require(conversationId: string, runId: string): ConversationRunSummary {
    const run = this.runs.get(runId);
    if (!run || run.conversationId !== conversationId) {
      throw new ConversationWorkspaceRepositoryError("not_found", "Run does not exist.");
    }
    return run;
  }

  private put(run: ConversationRunSummary): ConversationRunSummary {
    const parsed = conversationRunSummarySchema.parse(run);
    this.runs.set(parsed.runId, parsed);
    return { ...parsed };
  }
}
