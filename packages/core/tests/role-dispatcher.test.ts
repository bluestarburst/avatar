import { describe, expect, it, vi } from "vitest";
import {
  HarnessRpcError,
  deviceModelCatalogSchema,
  executeRoleWithBackup,
  type DeviceModelCatalog,
  type HermesModelReference,
  type PickerDeviceCapabilities,
  type RoleExecuteResult,
  type RoleRoutingConfiguration,
} from "../src/harness-fleet/index.js";

const ref = (model: string, provider = "llamacpp", connectionId = provider): HermesModelReference => ({
  version: 1,
  provider,
  connectionId,
  model,
});

const smallLocal = ref("qwen3.5:4b");
const largeLocal = ref("bonsai2.5:27b");
const claude = ref("claude-sonnet-4-6", "anthropic");

function makeDevice(deviceId: string, overrides: Partial<PickerDeviceCapabilities> = {}): PickerDeviceCapabilities {
  return {
    deviceId,
    displayName: deviceId,
    status: "online",
    isLocal: false,
    isConversationHost: false,
    canHostConversations: true,
    ...overrides,
  };
}

function makeCatalog(deviceId: string, readyModels: HermesModelReference[]): DeviceModelCatalog {
  return deviceModelCatalogSchema.parse({
    version: 1,
    deviceId,
    connections: [
      {
        connectionId: "llamacpp",
        provider: "llamacpp",
        name: "Hermes built-in",
        kind: "local",
        configured: true,
        models: [smallLocal, largeLocal].map((m) => ({
          model: m.model,
          ready: readyModels.some((r) => r.provider === "llamacpp" && r.model === m.model),
        })),
      },
      {
        connectionId: "anthropic",
        provider: "anthropic",
        name: "Anthropic",
        kind: "cloud",
        configured: readyModels.some((r) => r.provider === "anthropic"),
        models: [{ model: claude.model, ready: readyModels.some((r) => r.provider === "anthropic" && r.model === claude.model) }],
      },
    ],
  });
}

function fakeResult(profileId: string, hostDeviceId: string, modelUsed: HermesModelReference, replyText: string, servedContextTokens?: number): RoleExecuteResult {
  return {
    profileId,
    hostDeviceId,
    modelUsed,
    replyText,
    latencyMs: 42,
    ...(servedContextTokens ? { servedContextTokens } : {}),
  };
}

describe("executeRoleWithBackup", () => {
  const macBook = makeDevice("macbook-local", { displayName: "MacBook Pro", isLocal: true, isConversationHost: true });
  const winDesktop = makeDevice("win-rtx4090", { displayName: "RTX 4090 Desktop", isLocal: false });
  const thirdUnconfigured = makeDevice("linux-other", { displayName: "Linux Box", isLocal: false });

  const catalogs = {
    "macbook-local": makeCatalog("macbook-local", [smallLocal]),
    "win-rtx4090": makeCatalog("win-rtx4090", [largeLocal]),
    "linux-other": makeCatalog("linux-other", [largeLocal, claude]),
  };

  it("executes primary locally when the local host owns the profile", async () => {
    const routing: RoleRoutingConfiguration = {
      version: 1,
      profiles: {
        "assistant-companion": { primary: { deviceId: "macbook-local", model: smallLocal } },
      },
    };
    const executeLocal = vi.fn(async () => fakeResult("assistant-companion", "macbook-local", smallLocal, "Hello from MacBook", 65_536));
    const executeRemote = vi.fn();

    const outcome = await executeRoleWithBackup("assistant-companion", "Hi Teto", routing, [macBook, winDesktop], catalogs, {
      executeLocal,
      executeRemote,
    });

    expect(outcome).toEqual({
      status: "primary",
      profileId: "assistant-companion",
      executedOnDeviceId: "macbook-local",
      delegationMode: "local",
      modelUsed: smallLocal,
      replyText: "Hello from MacBook",
      latencyMs: 42,
      servedContextTokens: 65_536,
    });
    expect(executeLocal).toHaveBeenCalledTimes(1);
    expect(executeRemote).not.toHaveBeenCalled();
  });

  it("delegates remotely via fabric_delegate when primary is an enrolled desktop host", async () => {
    const routing: RoleRoutingConfiguration = {
      version: 1,
      profiles: {
        research: {
          primary: { deviceId: "win-rtx4090", model: largeLocal },
          backup: { deviceId: "macbook-local", model: smallLocal },
        },
      },
    };
    const executeLocal = vi.fn();
    const executeRemote = vi.fn(async () => fakeResult("research", "win-rtx4090", largeLocal, "Deep 256K synthesis", 262_144));

    const outcome = await executeRoleWithBackup("research", "Summarize this paper", routing, [macBook, winDesktop], catalogs, {
      executeLocal,
      executeRemote,
    });

    expect(outcome).toEqual({
      status: "primary",
      profileId: "research",
      executedOnDeviceId: "win-rtx4090",
      delegationMode: "fabric_delegate",
      modelUsed: largeLocal,
      replyText: "Deep 256K synthesis",
      latencyMs: 42,
      servedContextTokens: 262_144,
    });
    expect(executeRemote).toHaveBeenCalledWith({
      profileId: "research",
      deviceId: "win-rtx4090",
      prompt: "Summarize this paper",
      model: largeLocal,
    });
    expect(executeLocal).not.toHaveBeenCalled();
  });

  it("executes explicit backup immediately with visible backupNotice when primary host is already offline", async () => {
    const offlineWin = { ...winDesktop, status: "offline" as const };
    const routing: RoleRoutingConfiguration = {
      version: 1,
      profiles: {
        research: {
          primary: { deviceId: "win-rtx4090", model: largeLocal },
          backup: { deviceId: "macbook-local", model: smallLocal },
        },
      },
    };
    const executeLocal = vi.fn(async () => fakeResult("research", "macbook-local", smallLocal, "Backup answer from MacBook", 65_536));
    const executeRemote = vi.fn();

    const outcome = await executeRoleWithBackup("research", "Check status", routing, [macBook, offlineWin, thirdUnconfigured], catalogs, {
      executeLocal,
      executeRemote,
    });

    expect(outcome).toMatchObject({
      status: "backup_active",
      profileId: "research",
      executedOnDeviceId: "macbook-local",
      delegationMode: "local",
      modelUsed: smallLocal,
      replyText: "Backup answer from MacBook",
      primaryDeviceId: "win-rtx4090",
      primaryFailureReason: "primary_offline",
    });
    if (outcome.status === "backup_active") {
      expect(outcome.backupNotice).toContain("RTX 4090 Desktop is offline");
      expect(outcome.backupNotice).toContain("MacBook Pro");
    }
    expect(executeLocal).toHaveBeenCalledTimes(1);
    expect(executeRemote).not.toHaveBeenCalled();
  });

  it("fails over visibly mid-flight to explicit backup when primary remote call throws an offline/timeout error", async () => {
    const routing: RoleRoutingConfiguration = {
      version: 1,
      profiles: {
        research: {
          primary: { deviceId: "win-rtx4090", model: largeLocal },
          backup: { deviceId: "macbook-local", model: smallLocal },
        },
      },
    };
    const executeRemote = vi.fn(async () => {
      throw new HarnessRpcError("Remote Hermes management request timed out.");
    });
    const executeLocal = vi.fn(async () => fakeResult("research", "macbook-local", smallLocal, "Mid-flight backup reply", 65_536));

    const outcome = await executeRoleWithBackup("research", "Analyze logs", routing, [macBook, winDesktop], catalogs, {
      executeLocal,
      executeRemote,
    });

    expect(outcome).toMatchObject({
      status: "backup_active",
      profileId: "research",
      executedOnDeviceId: "macbook-local",
      delegationMode: "local",
      modelUsed: smallLocal,
      replyText: "Mid-flight backup reply",
      primaryDeviceId: "win-rtx4090",
    });
    if (outcome.status === "backup_active") {
      expect(outcome.primaryFailureReason).toContain("primary_midflight_offline");
      expect(outcome.backupNotice).toContain("RTX 4090 Desktop became unreachable");
      expect(outcome.backupNotice).toContain("MacBook Pro");
    }
    expect(executeRemote).toHaveBeenCalledTimes(1);
    expect(executeLocal).toHaveBeenCalledTimes(1);
  });

  it("fails closed when primary goes offline mid-flight and no backup is configured (never substitutes unconfigured hosts)", async () => {
    const routing: RoleRoutingConfiguration = {
      version: 1,
      profiles: {
        research: {
          primary: { deviceId: "win-rtx4090", model: largeLocal },
        },
      },
    };
    const executeRemote = vi.fn(async () => {
      throw new Error("Peer is offline and unreachable");
    });
    const executeLocal = vi.fn();

    const outcome = await executeRoleWithBackup("research", "Analyze logs", routing, [macBook, winDesktop, thirdUnconfigured], catalogs, {
      executeLocal,
      executeRemote,
    });

    expect(outcome).toMatchObject({
      status: "unavailable",
      profileId: "research",
      reason: "primary_midflight_offline",
    });
    if (outcome.status === "unavailable") {
      expect(outcome.notice).toContain("No backup host is configured");
    }
    expect(executeLocal).not.toHaveBeenCalled();
  });

  it("does not silently fail over on non-transport revoked/rejected errors", async () => {
    const routing: RoleRoutingConfiguration = {
      version: 1,
      profiles: {
        research: {
          primary: { deviceId: "win-rtx4090", model: largeLocal },
          backup: { deviceId: "macbook-local", model: smallLocal },
        },
      },
    };
    const executeRemote = vi.fn(async () => {
      throw new HarnessRpcError("Device access revoked.", {
        protocolVersion: 1,
        type: "result",
        messageId: "m1",
        senderDeviceId: "win-rtx4090",
        targetDeviceId: "macbook-local",
        harnessId: "win-rtx4090:research",
        authorityEpoch: "auth-1",
        issuedAt: "2026-11-26T00:00:00Z",
        expiresAt: "2026-11-26T00:05:00Z",
        commandId: "cmd-1",
        action: "role.execute",
        status: "revoked",
      });
    });
    const executeLocal = vi.fn();

    await expect(
      executeRoleWithBackup("research", "Run task", routing, [macBook, winDesktop], catalogs, {
        executeLocal,
        executeRemote,
      }),
    ).rejects.toThrow("Device access revoked.");
    expect(executeLocal).not.toHaveBeenCalled();
  });
});
