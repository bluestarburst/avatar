import { describe, expect, it } from "vitest";
import {
  compactionCheckpointSchema,
  harnessSessionLineageEntrySchema,
} from "../src/conversation/assistantIdentity.js";
import {
  memoryProviderStatusSchema,
  memoryProvenanceSchema,
} from "../src/conversation/memoryContract.js";
import {
  InMemoryExecutorStore,
} from "../src/conversation/executorStore.js";

const logicalAssistantId = "assistant:desktop-1";

describe("Assistant identity and memory contracts", () => {
  it("keeps lineage, checkpoints, and provider status replaceable metadata", async () => {
    const repository = new InMemoryExecutorStore();
    await repository.initialize("desktop-1");
    const lineage = harnessSessionLineageEntrySchema.parse({
      lineageEntryId: "lineage-1",
      logicalAssistantId,
      conversationId: "assistant-conversation",
      adapterId: "hermes-acp",
      harnessKind: "hermes",
      harnessSessionId: "session-1",
      parentLineageEntryId: null,
      checkpointId: null,
      reason: "initial",
      sourceHeadCursor: "1",
      createdAt: "2026-07-27T12:00:00.000Z",
      retiredAt: null,
    });
    const checkpoint = compactionCheckpointSchema.parse({
      checkpointId: "checkpoint-1",
      logicalAssistantId,
      conversationId: "assistant-conversation",
      parentCheckpointId: null,
      sourceFromCursor: "1",
      sourceThroughCursor: "10",
      sourceDigest: "f".repeat(64),
      harnessKind: "hermes",
      harnessVersion: "0.19.0",
      modelId: "test-model",
      promptVersion: "1",
      continuationSessionId: "session-2",
      createdAt: "2026-07-27T12:01:00.000Z",
    });
    const status = memoryProviderStatusSchema.parse({
      providerId: "holographic",
      displayName: "Local memory",
      version: null,
      namespace: logicalAssistantId,
      health: "ready",
      capabilities: {
        search: true,
        inspect: true,
        correct: true,
        forget: true,
        pin: true,
        flush: true,
        export: false,
        restore: false,
      },
      lastSuccessfulSyncAt: "2026-07-27T12:02:00.000Z",
      message: null,
      updatedAt: "2026-07-27T12:02:00.000Z",
    });

    await repository.saveHarnessLineage({ entry: lineage });
    await repository.saveCompactionCheckpoint({ checkpoint });
    await repository.saveMemoryProviderStatus({ logicalAssistantId, status });
    expect(await repository.listHarnessLineage(logicalAssistantId)).toEqual([lineage]);
    expect(await repository.listCompactionCheckpoints(logicalAssistantId)).toEqual([checkpoint]);
    expect(await repository.getMemoryProviderStatus(logicalAssistantId)).toEqual(status);
  });

  it("rejects unbounded or structurally unsafe memory metadata", () => {
    expect(() => memoryProviderStatusSchema.parse({
      providerId: "provider",
      displayName: "Provider",
      version: null,
      namespace: logicalAssistantId,
      health: "ready",
      capabilities: {
        search: true,
        inspect: true,
        correct: false,
        forget: true,
        pin: false,
        flush: true,
        export: false,
        restore: false,
      },
      lastSuccessfulSyncAt: null,
      message: null,
      updatedAt: "2026-07-27T12:00:00.000Z",
      apiKey: "must-not-cross-the-boundary",
    })).toThrow();
    expect(() => memoryProvenanceSchema.parse({
      sourceMessageIds: ["message-1"],
      sourceFromCursor: "10",
      sourceThroughCursor: "2",
      trustClass: "tool_evidence",
      observedAt: null,
    })).toThrow("reversed");
  });
});
