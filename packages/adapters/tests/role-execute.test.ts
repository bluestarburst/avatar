import { describe, expect, it, vi } from "vitest";
import {
  HarnessRpcClient,
  createHarnessId,
  type HarnessCommandEnvelope,
  type HarnessResultEnvelope,
  type HermesModelReference,
  type RoleExecuteResult,
} from "@assistant/core/harness-fleet";
import { HermesHarnessCommandExecutor } from "../src/hermes/commandExecutor.js";
import { RemoteHermesManagementAdapter } from "../src/hermes/remoteManagementAdapter.js";
import type { HermesManagementAdapter } from "../src/hermes/managementAdapter.js";

const largeModel: HermesModelReference = {
  version: 1,
  provider: "llamacpp",
  connectionId: "llamacpp",
  model: "bonsai2.5:27b",
};

function makeDurableReceipts() {
  const claimed = new Set<string>();
  const results = new Map<string, HarnessResultEnvelope>();
  return {
    claimed,
    results,
    claimExecution: vi.fn(async (key: string) => {
      if (claimed.has(key)) return false;
      claimed.add(key);
      return true;
    }),
    result: vi.fn(async (commandId: string) => results.get(commandId)),
    recordResult: vi.fn(async (envelope: HarnessResultEnvelope) => {
      results.set(envelope.commandId, envelope);
    }),
  };
}

describe("role.execute over assistant.harness.v1", () => {
  it("executes a signed role.execute turn via RemoteHermesManagementAdapter and claims idempotency", async () => {
    const harnessId = createHarnessId("win-rtx4090", "research");
    const receipts = makeDurableReceipts();
    const executeRoleTurn = vi.fn(async (profileId: string, prompt: string, modelOverride?: HermesModelReference): Promise<RoleExecuteResult> => ({
      profileId,
      hostDeviceId: "win-rtx4090",
      modelUsed: modelOverride ?? largeModel,
      replyText: `Processed: ${prompt}`,
      latencyMs: 125,
      servedContextTokens: 262_144,
    }));
    const management = { executeRoleTurn } as unknown as HermesManagementAdapter;
    const executor = new HermesHarnessCommandExecutor({
      management,
      hostDeviceId: "win-rtx4090",
      harnessId,
      profileId: "research",
      authorityEpoch: "epoch-1",
      receipts,
      authorizeSender: (deviceId) => deviceId === "macbook-1",
    });

    let rpc!: HarnessRpcClient;
    rpc = new HarnessRpcClient({
      send: async (message: HarnessCommandEnvelope) => {
        const outcome = await executor.execute(message);
        queueMicrotask(() => rpc.receive(outcome.result));
      },
    });

    const remote = new RemoteHermesManagementAdapter({
      rpc,
      profileId: "research",
      route: {
        localDeviceId: "macbook-1",
        targetDeviceId: "win-rtx4090",
        harnessId,
        authorityEpoch: "epoch-1",
      },
    });

    const first = await remote.executeRoleTurn("research", "Summarize 256K context", largeModel, {
      idempotencyKey: "turn-001",
    });
    expect(first).toEqual({
      profileId: "research",
      hostDeviceId: "win-rtx4090",
      modelUsed: largeModel,
      replyText: "Processed: Summarize 256K context",
      latencyMs: 125,
      servedContextTokens: 262_144,
    });
    expect(receipts.claimExecution).toHaveBeenCalledTimes(1);
    expect(executeRoleTurn).toHaveBeenCalledTimes(1);

    // Replaying the same idempotencyKey returns the cached durable result without re-executing!
    const replay = await remote.executeRoleTurn("research", "Summarize 256K context", largeModel, {
      idempotencyKey: "turn-001",
    });
    expect(replay).toEqual(first);
    expect(executeRoleTurn).toHaveBeenCalledTimes(1);
  });

  it("refuses role.execute when durable execution storage is missing or claim already exists without receipt", async () => {
    const harnessId = createHarnessId("win-rtx4090", "research");
    const executeRoleTurn = vi.fn();
    const management = { executeRoleTurn } as unknown as HermesManagementAdapter;

    // Missing receipts / claimExecution -> fail closed
    const noReceiptsExecutor = new HermesHarnessCommandExecutor({
      management,
      hostDeviceId: "win-rtx4090",
      harnessId,
      profileId: "research",
      authorityEpoch: "epoch-1",
    });
    const envelope: HarnessCommandEnvelope = {
      protocolVersion: 1,
      type: "command",
      messageId: "msg-1",
      senderDeviceId: "macbook-1",
      targetDeviceId: "win-rtx4090",
      harnessId,
      authorityEpoch: "epoch-1",
      issuedAt: new Date(Date.now() - 1000).toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      command: {
        action: "role.execute",
        commandId: "cmd-uncertain",
        expectedAuthorityEpoch: "epoch-1",
        profileId: "research",
        prompt: "Hello",
      },
    };
    const missingStorage = await noReceiptsExecutor.execute(envelope);
    expect(missingStorage.result.status).toBe("error");
    expect(missingStorage.result.error?.message).toContain("Durable execution storage");
    expect(executeRoleTurn).not.toHaveBeenCalled();

    // Already claimed without a recorded result (crash recovery uncertainty) -> fail closed, never replay!
    const receipts = makeDurableReceipts();
    const uncertainKey = JSON.stringify(["win-rtx4090", harnessId, "research", "role.execute", "cmd-uncertain"]);
    receipts.claimed.add(uncertainKey);
    const uncertainExecutor = new HermesHarnessCommandExecutor({
      management,
      hostDeviceId: "win-rtx4090",
      harnessId,
      profileId: "research",
      authorityEpoch: "epoch-1",
      receipts,
    });
    const uncertain = await uncertainExecutor.execute(envelope);
    expect(uncertain.result.status).toBe("error");
    expect(uncertain.result.error?.code).toBe("hermes_execution_uncertain");
    expect(executeRoleTurn).not.toHaveBeenCalled();
  });
});
