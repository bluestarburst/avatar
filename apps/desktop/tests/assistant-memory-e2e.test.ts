import { describe, expect, it } from "vitest";
import type {
  HarnessAdapter,
  HarnessEvent,
  HarnessInput,
  HarnessSession,
  HarnessStatus,
  PermissionDecision,
  SessionId,
  SessionOptions,
  ToolBrokerConfiguration,
} from "@assistant/adapters";
import {
  InMemoryExecutorStore,
  type MemoryControlRequest,
  type MemoryControlResult,
  type MemoryProviderStatus,
  type MemoryRecordSummary,
} from "@assistant/core/conversation";
import { ConversationHostService } from "../src/conversationHostService.js";
import { DesktopConversationWorkspaceController } from "../src/desktopConversationWorkspaceController.js";
import { normalizeHermesCompaction } from "../src/hermesCompaction.js";

import { hostService, turnLog } from "./support/turnLog.js";
describe("Assistant identity and memory deterministic E2E", () => {
  it("records Hermes compaction for two clients, survives restart, and controls memory", async () => {
    expect(normalizeHermesCompaction({
      sessionUpdate: "session_info_update",
      _meta: {
        hermes: {
          sessionProvenance: {
            acpSessionId: "hermes-acp-assistant-session",
            previousHermesSessionId: "hermes-internal-root",
            currentHermesSessionId: "hermes-internal-continuation-1",
            rootHermesSessionId: "hermes-internal-root",
            compressionDepth: 1,
            reason: "compression",
          },
        },
      },
    })).toMatchObject({
      continuationSessionId: "hermes-internal-continuation-1",
      metadata: { compressionDepth: 1 },
    });
    const repository = new InMemoryExecutorStore();
    const providerRecords = new Map<string, MemoryRecordSummary>([
      ["memory-1", memoryRecord("memory-1", "The user prefers indigo interfaces.")],
    ]);
    const firstHarness = new DeterministicMemoryHarness(providerRecords);
    const firstService = hostService({
      repository,
      harness: firstHarness,
      hostDeviceId: "desktop-host",
    });
    await firstService.initialize();
    const desktop = controller("desktop-host", firstService);
    const phone = controller("desktop-host", firstService);
    await desktop.initialize();
    const { conversationId } = await desktop.openAssistantConversation();
    await phone.initialize();
    await phone.selectConversation(conversationId);

    // No gate: the phone's prompt is accepted while the desktop's runs,
    // and replicas order them. This test follows the first turn's memory and restart path.
    await desktop.sendPrompt("Remember our shared deterministic timeline.", conversationId);
    await eventually(async () =>
      (await repository.listCompactionCheckpoints("assistant:desktop-host")).length === 1);

    firstHarness.releaseTurn();
    await firstService.waitForIdle();
    await desktop.refresh();
    await phone.refresh();

    const desktopConversation = desktop.getSnapshot().conversations.find(
      (conversation) => conversation.conversationId === conversationId,
    );
    const phoneConversation = phone.getSnapshot().conversations.find(
      (conversation) => conversation.conversationId === conversationId,
    );
    expect(desktopConversation?.assistant?.gate).toBeNull();
    expect(phoneConversation).toEqual(desktopConversation);
    expect(phone.getSnapshot().projections[conversationId]?.messages)
      .toEqual(desktop.getSnapshot().projections[conversationId]?.messages);
    const checkpoints = await repository.listCompactionCheckpoints("assistant:desktop-host");
    const lineage = await repository.listHarnessLineage("assistant:desktop-host");
    expect(checkpoints).toEqual([
      expect.objectContaining({
        conversationId,
        continuationSessionId: "hermes-internal-continuation-1",
        sourceDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
      }),
    ]);
    expect(lineage.map((entry) => entry.reason)).toEqual(["initial", "compaction"]);
    await firstService.dispose();

    const restartedHarness = new DeterministicMemoryHarness(providerRecords);
    restartedHarness.releaseTurn();
    const restartedService = hostService({
      log: turnLog(firstService),
      repository,
      harness: restartedHarness,
      hostDeviceId: "desktop-host",
    });
    await restartedService.initialize();
    const restartedDesktop = controller(
      "desktop-host",
      restartedService);
    await restartedDesktop.initialize();
    await restartedDesktop.selectConversation(conversationId);
    expect(restartedDesktop.getSnapshot().conversations.find(
      (conversation) => conversation.conversationId === conversationId,
    )).toEqual(desktopConversation);
    expect(await repository.listCompactionCheckpoints("assistant:desktop-host"))
      .toEqual(checkpoints);

    expect(await restartedDesktop.getMemoryStatus(conversationId))
      .toMatchObject({ providerId: "hermes.holographic", health: "ready" });
    expect((await restartedDesktop.controlMemory(
      { kind: "search", query: "indigo", limit: 20 },
      conversationId,
    )).records).toHaveLength(1);
    await restartedDesktop.controlMemory({
      kind: "correct",
      memoryId: "memory-1",
      correction: "The user prefers calm indigo interfaces.",
    }, conversationId);
    expect((await restartedDesktop.controlMemory({
      kind: "inspect",
      memoryId: "memory-1",
    }, conversationId)).records[0]?.summary).toBe(
      "The user prefers calm indigo interfaces.",
    );
    await restartedDesktop.controlMemory({
      kind: "forget",
      memoryId: "memory-1",
    }, conversationId);
    expect((await restartedDesktop.controlMemory(
      { kind: "list", limit: 20 },
      conversationId,
    )).records).toEqual([]);
    expect(await repository.getMemoryProviderStatus("assistant:desktop-host"))
      .toMatchObject({ providerId: "hermes.holographic", health: "ready" });
    await restartedService.dispose();
  });
});

class DeterministicMemoryHarness implements HarnessAdapter {
  readonly metadata = {
    id: "hermes",
    name: "Hermes",
    version: "0.19.0",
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
    },
  };

  private release!: () => void;
  private turn = new Promise<void>((resolve) => {
    this.release = resolve;
  });
  private readonly sessions = new Set<string>();

  constructor(private readonly records: Map<string, MemoryRecordSummary>) {}

  releaseTurn(): void {
    this.release();
  }

  async doctor(): Promise<HarnessStatus> {
    return {
      ready: true,
      installed: true,
      version: "0.19.0",
      message: "Ready",
      missingSetup: [],
    };
  }

  async diagnostics() {
    return { healthy: true, running: true, recoverable: true, details: {} };
  }

  async *install(): AsyncIterable<HarnessEvent> {}
  async start(): Promise<void> {}
  async recover(): Promise<void> {}
  async configureToolBroker(_configuration: ToolBrokerConfiguration): Promise<void> {}

  async listSessions(): Promise<HarnessSession[]> {
    return [...this.sessions].map((sessionId) => ({ sessionId }));
  }

  async createSession(_options: SessionOptions): Promise<SessionId> {
    const sessionId = "hermes-acp-assistant-session";
    this.sessions.add(sessionId);
    return sessionId;
  }

  async loadSession(sessionId: SessionId): Promise<HarnessSession> {
    this.sessions.add(sessionId);
    return { sessionId };
  }

  async *prompt(
    sessionId: SessionId,
    input: HarnessInput,
    signal: AbortSignal,
  ): AsyncIterable<HarnessEvent> {
    yield {
      kind: "compaction",
      requestId: input.requestId,
      sessionId,
      payload: {
        continuationSessionId: "hermes-internal-continuation-1",
        metadata: {
          previousHermesSessionId: "hermes-internal-root",
          currentHermesSessionId: "hermes-internal-continuation-1",
          compressionDepth: 1,
          modelId: "deterministic-model",
        },
      },
    };
    // Hermes ACP updates are at-least-once observations. The host must not
    // create a second checkpoint or lineage edge for the same continuation.
    yield {
      kind: "compaction",
      requestId: input.requestId,
      sessionId,
      payload: {
        continuationSessionId: "hermes-internal-continuation-1",
        metadata: {
          previousHermesSessionId: "hermes-internal-root",
          currentHermesSessionId: "hermes-internal-continuation-1",
          compressionDepth: 1,
          modelId: "deterministic-model",
        },
      },
    };
    await Promise.race([
      this.turn,
      new Promise<never>((_, reject) => {
        signal.addEventListener("abort", () => reject(
          new DOMException("Operation aborted", "AbortError"),
        ), { once: true });
      }),
    ]);
    yield {
      kind: "complete",
      requestId: input.requestId,
      sessionId,
      text: "One canonical Assistant response.",
    };
  }

  async cancel(_requestId: string): Promise<void> {}
  async respondToPermission(_requestId: string, _decision: PermissionDecision): Promise<void> {}

  async memoryStatus(): Promise<MemoryProviderStatus> {
    return memoryStatus();
  }

  async controlMemory(request: MemoryControlRequest): Promise<MemoryControlResult> {
    if (request.kind === "correct") {
      const existing = this.records.get(request.memoryId);
      if (!existing) throw new Error("Memory was not found.");
      this.records.set(request.memoryId, {
        ...existing,
        title: request.correction,
        summary: request.correction,
      });
    }
    if (request.kind === "forget") this.records.delete(request.memoryId);
    let records = [...this.records.values()];
    if (request.kind === "search") {
      const query = request.query.toLowerCase();
      records = records.filter((record) => record.summary.toLowerCase().includes(query));
    }
    if (request.kind === "inspect") {
      records = records.filter((record) => record.memoryId === request.memoryId);
    }
    if (!["list", "search", "inspect"].includes(request.kind)) records = [];
    return { status: memoryStatus(), records, artifactId: null };
  }

  async stop(): Promise<void> {}
}

function controller(
  hostDeviceId: string,
  service: ConversationHostService,
): DesktopConversationWorkspaceController {
  return new DesktopConversationWorkspaceController({
    hostDeviceId,
    readLog: turnLog(service).readLog,
    service,
  });
}

function memoryStatus(): MemoryProviderStatus {
  return {
    providerId: "hermes.holographic",
    displayName: "Local memory",
    version: "0.19.0",
    namespace: "assistant",
    health: "ready",
    capabilities: {
      search: true,
      inspect: true,
      correct: true,
      forget: true,
      pin: false,
      flush: true,
      export: false,
      restore: false,
    },
    lastSuccessfulSyncAt: "2026-01-01T00:00:00.000Z",
    message: null,
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

function memoryRecord(memoryId: string, summary: string): MemoryRecordSummary {
  return {
    memoryId,
    title: summary,
    summary,
    pinned: false,
    superseded: false,
    confidence: 0.75,
    validFrom: "2026-01-01T00:00:00.000Z",
    validThrough: null,
    provenance: {
      sourceMessageIds: [],
      sourceFromCursor: null,
      sourceThroughCursor: null,
      trustClass: "assistant_inference",
      observedAt: "2026-01-01T00:00:00.000Z",
    },
  };
}

async function eventually(predicate: () => Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error("Deterministic E2E condition was not reached.");
}
