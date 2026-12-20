import { describe, expect, it } from "vitest";
import {
  deviceModelCatalogSchema,
  resolveRoleExecutionRoute,
  roleRoutingConfigurationSchema,
  type DeviceModelCatalog,
  type HermesModelReference,
  type PickerDeviceCapabilities,
  type RoleRoutingConfiguration,
} from "../src/harness-fleet/index.js";

const ref = (model: string, provider = "llamacpp", connectionId = provider): HermesModelReference => ({
  version: 1,
  provider,
  connectionId,
  model,
});

const qwen = ref("qwen3.5:4b");
const bonsai = ref("bonsai2.5:27b");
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
        models: [qwen, bonsai].map((m) => ({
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

describe("roleRoutingConfigurationSchema", () => {
  it("validates strict per-profile routing and rejects secrets or invalid profile IDs", () => {
    const valid = roleRoutingConfigurationSchema.parse({
      version: 1,
      profiles: {
        "assistant-companion": { primary: { deviceId: "win-4090", model: qwen } },
        default: {
          primary: { deviceId: "win-4090", model: bonsai },
          backup: { deviceId: "mac-studio", model: claude },
        },
      },
    });
    expect(valid.profiles.default?.backup?.deviceId).toBe("mac-studio");

    expect(() => roleRoutingConfigurationSchema.parse({
      version: 1,
      profiles: {
        default: {
          primary: { deviceId: "win-4090", model: { ...qwen, apiKey: "secret" } },
        },
      },
    })).toThrow();
  });
});

describe("resolveRoleExecutionRoute", () => {
  const localWin = makeDevice("win-4090", { displayName: "RTX 4090 PC", isLocal: true, isConversationHost: true });
  const remoteMac = makeDevice("mac-studio", { displayName: "Mac Studio", isLocal: false });
  const thirdDevice = makeDevice("linux-box", { displayName: "Linux Box", isLocal: false });

  it("routes locally when primary is the local host and model is ready", () => {
    const routing: RoleRoutingConfiguration = {
      version: 1,
      profiles: {
        "assistant-companion": { primary: { deviceId: "win-4090", model: qwen } },
      },
    };
    const route = resolveRoleExecutionRoute("assistant-companion", routing, [localWin, remoteMac], {
      "win-4090": makeCatalog("win-4090", [qwen]),
    });
    expect(route).toEqual({
      status: "primary",
      profileId: "assistant-companion",
      deviceId: "win-4090",
      model: qwen,
      delegationMode: "local",
    });
  });

  it("uses fabric_delegate when primary is an enrolled remote host", () => {
    const routing: RoleRoutingConfiguration = {
      version: 1,
      profiles: {
        research: { primary: { deviceId: "mac-studio", model: bonsai } },
      },
    };
    const route = resolveRoleExecutionRoute("research", routing, [localWin, remoteMac], {
      "mac-studio": makeCatalog("mac-studio", [bonsai]),
    });
    expect(route).toEqual({
      status: "primary",
      profileId: "research",
      deviceId: "mac-studio",
      model: bonsai,
      delegationMode: "fabric_delegate",
    });
  });

  it("fails over visibly ONLY to an explicitly configured backup when primary is offline", () => {
    const offlineWin = { ...localWin, status: "offline" as const };
    const routing: RoleRoutingConfiguration = {
      version: 1,
      profiles: {
        default: {
          primary: { deviceId: "win-4090", model: bonsai },
          backup: { deviceId: "mac-studio", model: claude },
        },
      },
    };
    const route = resolveRoleExecutionRoute("default", routing, [offlineWin, remoteMac], {
      "mac-studio": makeCatalog("mac-studio", [claude]),
    });
    expect(route).toMatchObject({
      status: "backup_active",
      profileId: "default",
      deviceId: "mac-studio",
      model: claude,
      delegationMode: "fabric_delegate",
      primaryDeviceId: "win-4090",
      reason: "primary_offline",
    });
    if (route.status === "backup_active") {
      expect(route.notice).toContain("RTX 4090 PC is offline");
      expect(route.notice).toContain("Mac Studio");
    }
  });

  it("fails over visibly to explicit backup when primary model is unavailable", () => {
    const routing: RoleRoutingConfiguration = {
      version: 1,
      profiles: {
        coding: {
          primary: { deviceId: "win-4090", model: bonsai },
          backup: { deviceId: "win-4090", model: qwen },
        },
      },
    };
    const route = resolveRoleExecutionRoute("coding", routing, [localWin], {
      "win-4090": makeCatalog("win-4090", [qwen]),
    });
    expect(route).toMatchObject({
      status: "backup_active",
      deviceId: "win-4090",
      model: qwen,
      delegationMode: "local",
      reason: "primary_model_unavailable",
    });
  });

  it("fails closed without substituting an unconfigured third host or cloud model", () => {
    const offlineWin = { ...localWin, status: "offline" as const };
    const routing: RoleRoutingConfiguration = {
      version: 1,
      profiles: {
        default: { primary: { deviceId: "win-4090", model: bonsai } },
      },
    };
    const route = resolveRoleExecutionRoute("default", routing, [offlineWin, remoteMac, thirdDevice], {
      "mac-studio": makeCatalog("mac-studio", [bonsai, claude]),
      "linux-box": makeCatalog("linux-box", [bonsai, claude]),
    });
    expect(route).toMatchObject({
      status: "unavailable",
      profileId: "default",
      primaryDeviceId: "win-4090",
      reason: "primary_offline",
    });
    if (route.status === "unavailable") {
      expect(route.notice).toContain("No backup host is configured");
    }
  });

  it("fails closed when both primary and explicit backup are unavailable", () => {
    const offlineWin = { ...localWin, status: "offline" as const };
    const offlineMac = { ...remoteMac, status: "offline" as const };
    const routing: RoleRoutingConfiguration = {
      version: 1,
      profiles: {
        default: {
          primary: { deviceId: "win-4090", model: bonsai },
          backup: { deviceId: "mac-studio", model: claude },
        },
      },
    };
    const route = resolveRoleExecutionRoute("default", routing, [offlineWin, offlineMac, thirdDevice], {
      "linux-box": makeCatalog("linux-box", [bonsai, claude]),
    });
    expect(route).toMatchObject({
      status: "unavailable",
      primaryDeviceId: "win-4090",
      backupDeviceId: "mac-studio",
      reason: "backup_offline",
    });
  });
});
