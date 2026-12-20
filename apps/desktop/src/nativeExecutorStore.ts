import type {
  AdmitRunInput,
  CancelRunInput,
  CompactionCheckpoint,
  ConversationRunSummary,
  ConversationWorkspaceMetadata,
  ExecutorStore,
  FinishRunInput,
  FinishRunResult,
  HarnessSessionLineageEntry,
  HarnessSessionRecord,
  MemoryProviderStatus,
  NativeHumanObservation,
  SaveCompactionCheckpointInput,
  SaveHarnessLineageInput,
  SaveHarnessSessionInput,
  SaveMemoryProviderStatusInput,
  StartRunInput,
} from "@assistant/core/conversation";
import { initializeNativeConversationWorkspace, nativeExecutorRequest } from "./tauriBridge.js";

/** The executor's local tables in the native database. */
export class NativeExecutorStore implements ExecutorStore {
  async initialize(hostDeviceId: string): Promise<ConversationWorkspaceMetadata> {
    const result = await initializeNativeConversationWorkspace(hostDeviceId);
    if (!result) throw unavailable();
    return { schemaVersion: result.schemaVersion, hostEpoch: result.hostEpoch, hostDeviceId: result.hostDeviceId };
  }

  async admitRun(input: AdmitRunInput): Promise<{ duplicate: boolean; run: ConversationRunSummary }> {
    return required(await nativeExecutorRequest({ type: "admit_run", request: input }));
  }

  async startRun(input: StartRunInput): Promise<ConversationRunSummary> {
    return required(await nativeExecutorRequest({ type: "start_run", request: input }));
  }

  async finishRun(input: FinishRunInput): Promise<FinishRunResult> {
    return required(await nativeExecutorRequest({ type: "finish_run", request: input }));
  }

  async cancelRun(input: CancelRunInput): Promise<{ duplicate: boolean; run: ConversationRunSummary }> {
    return required(await nativeExecutorRequest({ type: "cancel_run", request: input }));
  }

  async getRun(runId: string): Promise<ConversationRunSummary | undefined> {
    return optional(await nativeExecutorRequest({ type: "get_run", run_id: runId }));
  }

  async listRecoverableRuns(): Promise<ConversationRunSummary[]> {
    return required(await nativeExecutorRequest({ type: "list_recoverable_runs" }));
  }

  async listNativeHumanObservations(): Promise<NativeHumanObservation[]> {
    return required(await nativeExecutorRequest({ type: "list_native_human_observations" }));
  }

  async saveHarnessSession(input: SaveHarnessSessionInput): Promise<HarnessSessionRecord> {
    return required(await nativeExecutorRequest({ type: "save_harness_session", request: input }));
  }

  async getHarnessSession(conversationId: string, adapterId: string): Promise<HarnessSessionRecord | undefined> {
    return optional(await nativeExecutorRequest({ type: "get_harness_session", conversation_id: conversationId, adapter_id: adapterId }));
  }

  async listHarnessSessions(adapterId: string): Promise<HarnessSessionRecord[]> {
    return required(await nativeExecutorRequest({ type: "list_harness_sessions", adapter_id: adapterId }));
  }

  async saveHarnessLineage(input: SaveHarnessLineageInput): Promise<HarnessSessionLineageEntry> {
    return required(await nativeExecutorRequest({ type: "save_harness_lineage", request: input }));
  }

  async listHarnessLineage(logicalAssistantId: string): Promise<HarnessSessionLineageEntry[]> {
    return required(await nativeExecutorRequest({ type: "list_harness_lineage", logical_assistant_id: logicalAssistantId }));
  }

  async saveCompactionCheckpoint(input: SaveCompactionCheckpointInput): Promise<CompactionCheckpoint> {
    return required(await nativeExecutorRequest({ type: "save_compaction_checkpoint", request: input }));
  }

  async listCompactionCheckpoints(logicalAssistantId: string): Promise<CompactionCheckpoint[]> {
    return required(await nativeExecutorRequest({ type: "list_compaction_checkpoints", logical_assistant_id: logicalAssistantId }));
  }

  async saveMemoryProviderStatus(input: SaveMemoryProviderStatusInput): Promise<MemoryProviderStatus> {
    return required(await nativeExecutorRequest({ type: "save_memory_provider_status", request: input }));
  }

  async getMemoryProviderStatus(logicalAssistantId: string): Promise<MemoryProviderStatus | undefined> {
    return optional(await nativeExecutorRequest({ type: "get_memory_provider_status", logical_assistant_id: logicalAssistantId }));
  }
}

function unavailable(): Error {
  return new Error("The native conversation workspace is unavailable.");
}

function required<T>(value: T | null): T {
  if (value === null) throw unavailable();
  return value;
}

function optional<T>(value: T | null): T | undefined {
  return value ?? undefined;
}
