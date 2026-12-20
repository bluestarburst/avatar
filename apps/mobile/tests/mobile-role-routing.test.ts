import { describe, expect, it, vi } from "vitest";

const tauri = vi.hoisted(() => {
  class Channel<T> { onmessage?: (value: T) => void; }
  return { invoke: vi.fn(), Channel };
});
vi.mock("@tauri-apps/api/core", () => tauri);

import {
  deviceModelCatalogSchema,
  HarnessRpcError,
  tinyModelReference,
  type HermesModelReference,
} from "@assistant/core/harness-fleet";
import { createOnDeviceModelClient, onDeviceCapability, type OnDeviceGeneration, type OnDeviceModelStatus } from "../src/onDeviceModel.js";
import {
  dispatchMobileProfileRoleTurn,
  effectiveMobileRoleRouting,
  mobileRoutingDevices,
  profileRouteFor,
} from "../src/mobileRoleRouting.js";

const GIB = 1024 ** 3;
const desktopModel: HermesModelReference = { version: 1, provider: "llamacpp", connectionId: "llamacpp", model: "qwen3.6:27b" };
const tiny = tinyModelReference("qwen3-0.6b-q4-k-m");
const hostCatalog = deviceModelCatalogSchema.parse({
  version: 1, deviceId: "desk", connections: [], assignments: { workers: desktopModel, conversation: desktopModel },
});

function status(overrides: Partial<OnDeviceModelStatus> = {}): OnDeviceModelStatus {
  return {
    model: {
      id: tiny.model, label: "Qwen3 0.6B", bytes: 396_705_472, sha256: "a".repeat(64), runtimeRevision: "b10000",
      contextTokens: 4096, estimatedPeakBytes: GIB, repo: "unsloth/Qwen3-0.6B-GGUF", revision: "rev", file: "model.gguf",
    },
    qualification: "wiring-test-only", simulator: true, runtimeSupported: true, hardwareClass: "iPhone18,1",
    totalRamBytes: 64 * GIB, availableRamBytes: 16 * GIB, installed: true, loaded: false,
    ...overrides,
  };
}

const generation: OnDeviceGeneration = {
  qualification: "wiring-test-only", replyText: "Tides come from the Moon.", latencyMs: 900, firstTokenMs: 300,
  tokensPerSecond: 25, generatedTokens: 8, peakAppMemoryBytes: 900_000_000, servedContextTokens: 4096,
};

function setup(hostOnline: boolean, wiring = true) {
  const host = { deviceId: "desk", displayName: "Desktop", online: hostOnline };
  const capability = onDeviceCapability(status(), wiring);
  const devices = mobileRoutingDevices(host, "phone", capability);
  const stored = { version: 1 as const, profiles: { default: profileRouteFor({ deviceId: "desk", model: desktopModel }, { deviceId: "phone", model: tiny }) } };
  const routing = effectiveMobileRoleRouting(stored, ["default"], host, hostCatalog);
  const onDevice = { generate: vi.fn(async (_prompt: string, onDelta?: (text: string) => void) => { onDelta?.("Tides "); onDelta?.("come from the Moon."); return generation; }) };
  const executeRemote = vi.fn(async () => ({ profileId: "default", hostDeviceId: "desk", modelUsed: desktopModel, replyText: "Desktop reply", latencyMs: 10 }));
  return { routing, devices, onDevice, executeRemote };
}

describe("mobile profile role dispatch", () => {
  it("sends capable work to the desktop host and never touches the phone model", async () => {
    const { routing, devices, onDevice, executeRemote } = setup(true);
    const outcome = await dispatchMobileProfileRoleTurn({ profileId: "default", prompt: "Plan my week", routing, devices, catalogs: {}, phoneDeviceId: "phone", executeRemote, onDevice });
    expect(executeRemote).toHaveBeenCalledWith(expect.objectContaining({ deviceId: "desk", profileId: "default", model: desktopModel }));
    expect(onDevice.generate).not.toHaveBeenCalled();
    expect(outcome).toMatchObject({ status: "primary", replyText: "Desktop reply" });
  });

  it("streams the on-device backup and labels it tool-less when the desktop is offline", async () => {
    const { routing, devices, onDevice, executeRemote } = setup(false);
    const deltas: string[] = [];
    const outcome = await dispatchMobileProfileRoleTurn({
      profileId: "default", prompt: "What causes tides?", routing, devices, catalogs: {}, phoneDeviceId: "phone",
      executeRemote, onDevice, onDelta: (text) => deltas.push(text),
    });
    expect(executeRemote).not.toHaveBeenCalled();
    expect(deltas.join("")).toBe("Tides come from the Moon.");
    expect(outcome).toMatchObject({
      status: "backup_active", toolless: true, replyText: "Tides come from the Moon.",
      backupNotice: "Desktop is offline — answered on this iPhone without tools.",
      generation: { qualification: "wiring-test-only" },
    });
  });

  it("falls back to the phone when the desktop drops mid-turn", async () => {
    const { routing, devices, onDevice } = setup(true);
    const outcome = await dispatchMobileProfileRoleTurn({
      profileId: "default", prompt: "Hi", routing, devices, catalogs: {}, phoneDeviceId: "phone", onDevice,
      executeRemote: async () => { throw new HarnessRpcError("Hermes role turn timed out."); },
    });
    expect(outcome).toMatchObject({ status: "backup_active", toolless: true });
  });

  it("fails closed when the phone model is not qualified and no other host is ready", async () => {
    const { routing, onDevice, executeRemote } = setup(false);
    const devices = mobileRoutingDevices({ deviceId: "desk", displayName: "Desktop", online: false }, "phone", onDeviceCapability(status(), false));
    const outcome = await dispatchMobileProfileRoleTurn({ profileId: "default", prompt: "Hi", routing, devices, catalogs: {}, phoneDeviceId: "phone", executeRemote, onDevice });
    expect(onDevice.generate).not.toHaveBeenCalled();
    expect(outcome).toMatchObject({ status: "unavailable", reason: "backup_model_unavailable" });
  });

  it("defaults every profile without a stored route to its desktop host with no backup", () => {
    const routing = effectiveMobileRoleRouting(undefined, ["default", "assistant-companion"], { deviceId: "desk", displayName: "Desktop", online: true }, hostCatalog);
    expect(routing.profiles.default).toEqual({ primary: { deviceId: "desk", model: desktopModel } });
    expect(routing.profiles["assistant-companion"]).toEqual({ primary: { deviceId: "desk", model: desktopModel } });
  });

  it("records the lightweight opt-in whenever the phone is chosen as a primary", () => {
    expect(profileRouteFor({ deviceId: "phone", model: tiny }, undefined)).toEqual({ primary: { deviceId: "phone", model: tiny }, toollessPrimary: "lightweight_conversation" });
    expect(profileRouteFor({ deviceId: "desk", model: desktopModel }, undefined)).toEqual({ primary: { deviceId: "desk", model: desktopModel } });
  });

  it("never lets the phone host conversations", () => {
    const phone = mobileRoutingDevices(undefined, "phone", onDeviceCapability(status(), true))[0];
    expect(phone).toMatchObject({ canHostConversations: false, isConversationHost: false, tinyModelHost: { toolless: true } });
  });
});

describe("on-device model plugin client", () => {
  it("streams generation deltas through a Tauri channel", async () => {
    tauri.invoke.mockImplementation(async (_command: string, args?: { onDelta?: { onmessage?: (text: string) => void } }) => {
      args?.onDelta?.onmessage?.("Hi");
      return generation;
    });
    const deltas: string[] = [];
    await expect(createOnDeviceModelClient(tauri.invoke).generate("Hello", (text) => deltas.push(text))).resolves.toBe(generation);
    expect(tauri.invoke).toHaveBeenCalledWith("plugin:local-llm|generate", expect.objectContaining({ prompt: "Hello" }));
    expect(deltas).toEqual(["Hi"]);
  });

  it("reads status without installing or loading anything", async () => {
    tauri.invoke.mockReset().mockResolvedValue(status({ qualification: "unqualified", simulator: false }));
    await createOnDeviceModelClient(tauri.invoke).status();
    expect(tauri.invoke.mock.calls.map(([command]) => command)).toEqual(["plugin:local-llm|status"]);
  });
});
