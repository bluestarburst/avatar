import { describe, expect, it, vi } from "vitest";
import {
  HarnessRpcError,
  evaluateTinyModelHost,
  evaluateTinyModelHostOptions,
  executeRoleWithBackup,
  resolveRoleExecutionRoute,
  tinyModelReference,
  type HermesModelReference,
  type PickerDeviceCapabilities,
  type RoleExecuteResult,
  type RoleRoutingConfiguration,
  type TinyModelHostCapability,
  type TinyModelNativeStatus,
} from "../src/harness-fleet/index.js";

const GIB = 1024 ** 3;
const desktopModel: HermesModelReference = { version: 1, provider: "llamacpp", connectionId: "llamacpp", model: "qwen3.6:27b" };
const tiny = tinyModelReference("qwen3-0.6b-q4-k-m");
const gate = { deviceLabel: "this iPhone", acceptWiringTestOnly: false };

function nativeStatus(overrides: Partial<TinyModelNativeStatus> = {}): TinyModelNativeStatus {
  return {
    model: { id: tiny.model, label: "Qwen3 0.6B", bytes: 396_705_472, sha256: "a".repeat(64), runtimeRevision: "b10000", contextTokens: 4096, estimatedPeakBytes: GIB },
    qualification: "qualified",
    simulator: false,
    runtimeSupported: true,
    hardwareClass: "iPhone17,1",
    totalRamBytes: 8 * GIB,
    availableRamBytes: 5 * GIB,
    installed: true,
    loaded: false,
    ...overrides,
  };
}

function usableTiny(): TinyModelHostCapability {
  const capability = evaluateTinyModelHost(nativeStatus(), gate);
  if (!capability?.selectable) throw new Error("fixture must be selectable");
  return capability;
}

const desktop = (status: PickerDeviceCapabilities["status"] = "online"): PickerDeviceCapabilities => ({
  deviceId: "desk", displayName: "Desktop", status, isLocal: false, isConversationHost: true, canHostConversations: true,
});
const phone = (capability: TinyModelHostCapability | undefined = usableTiny()): PickerDeviceCapabilities => ({
  deviceId: "phone", displayName: "This iPhone", status: "online", isLocal: true, isConversationHost: false, canHostConversations: false,
  ...(capability ? { tinyModelHost: capability } : {}),
});

function routing(profileId: string, route: RoleRoutingConfiguration["profiles"][string]): RoleRoutingConfiguration {
  return { version: 1, profiles: { [profileId]: route } };
}

const reply = (deviceId: string, model: HermesModelReference, text: string): RoleExecuteResult => ({
  profileId: "default", hostDeviceId: deviceId, modelUsed: model, replyText: text, latencyMs: 5,
});

describe("tiny model qualification gate", () => {
  it("disables an unqualified model with the desktop fallback reason", () => {
    const capability = evaluateTinyModelHost(nativeStatus({ qualification: "unqualified" }), gate);
    expect(capability).toMatchObject({ selectable: false, reason: "Not qualified on this iPhone yet — replies go to your desktop." });
  });

  it("rejects a simulator that claims qualification", () => {
    const capability = evaluateTinyModelHost(nativeStatus({ simulator: true, qualification: "qualified" }), { ...gate, acceptWiringTestOnly: true });
    expect(capability).toMatchObject({ selectable: false, qualification: "unqualified" });
  });

  it("accepts a wiring-only outcome only when the debug override is on and the device is a simulator", () => {
    const wiring = nativeStatus({ simulator: true, qualification: "wiring-test-only", totalRamBytes: 64 * GIB, availableRamBytes: 16 * GIB });
    expect(evaluateTinyModelHost(wiring, gate)?.selectable).toBe(false);
    expect(evaluateTinyModelHost({ ...wiring, simulator: false }, { ...gate, acceptWiringTestOnly: true })?.selectable).toBe(false);
    expect(evaluateTinyModelHost(wiring, { ...gate, acceptWiringTestOnly: true })).toMatchObject({ selectable: true, qualification: "wiring-test-only" });
  });

  it("fails closed when the shared fit evaluator finds too little live memory", () => {
    const capability = evaluateTinyModelHost(nativeStatus({ availableRamBytes: 2 * GIB }), gate);
    expect(capability?.selectable).toBe(false);
    expect(capability?.reason).toMatch(/RAM/);
  });

  it("offers the phone as a primary only for profiles without tool needs", () => {
    const status = nativeStatus();
    const capability = usableTiny();
    const host = { deviceId: "phone", displayName: "this iPhone" };
    const [capable] = evaluateTinyModelHostOptions("default", "primary", host, status, capability, {});
    const [chat] = evaluateTinyModelHostOptions("assistant-companion", "primary", host, status, capability, {});
    const [backup] = evaluateTinyModelHostOptions("default", "backup", host, status, capability, {});
    expect(capable).toMatchObject({ selectable: false, disabledReason: expect.stringMatching(/needs Hermes tools/) });
    expect(chat?.selectable).toBe(true);
    expect(backup?.selectable).toBe(true);
  });

  it("treats a host-defined profile id as needing tools when offering a phone primary", () => {
    const host = { deviceId: "phone", displayName: "this iPhone" };
    for (const profileId of ["coder", "researcher", "my-custom-profile"]) {
      const [option] = evaluateTinyModelHostOptions(profileId, "primary", host, nativeStatus(), usableTiny(), {});
      expect(option).toMatchObject({ selectable: false, disabledReason: expect.stringMatching(/needs Hermes tools/) });
    }
  });

  it("offers exactly one phone option, carrying the tool-less model reference", () => {
    const host = { deviceId: "phone", displayName: "this iPhone" };
    for (const slot of ["primary", "backup"] as const) {
      const options = evaluateTinyModelHostOptions("assistant-companion", slot, host, nativeStatus(), usableTiny(), {});
      expect(options).toHaveLength(1);
      expect(options[0]?.reference).toEqual(tiny);
    }
  });

  it("shows the qualification reason on a disabled phone option", () => {
    const status = nativeStatus({ qualification: "unqualified" });
    const [option] = evaluateTinyModelHostOptions("default", "backup", { deviceId: "phone" }, status, evaluateTinyModelHost(status, gate), {});
    expect(option).toMatchObject({ selectable: false, disabledReason: "Not qualified on this iPhone yet — replies go to your desktop." });
  });
});

describe("profile routing with a tool-less phone", () => {
  it("routes a capable profile to its desktop primary even when a phone backup exists", () => {
    const route = resolveRoleExecutionRoute("default", routing("default", {
      primary: { deviceId: "desk", model: desktopModel }, backup: { deviceId: "phone", model: tiny },
    }), [desktop(), phone()], {});
    expect(route).toMatchObject({ status: "primary", deviceId: "desk", delegationMode: "fabric_delegate" });
    expect(route.status === "primary" && route.toolless).toBeFalsy();
  });

  it("answers on the phone backup with a tool-less label when the desktop is offline", async () => {
    const executeRemote = vi.fn();
    const executeLocal = vi.fn(async () => reply("phone", tiny, "Tides come from the Moon."));
    const outcome = await executeRoleWithBackup("default", "What causes tides?", routing("default", {
      primary: { deviceId: "desk", model: desktopModel }, backup: { deviceId: "phone", model: tiny },
    }), [desktop("offline"), phone()], {}, { executeRemote, executeLocal });
    expect(executeRemote).not.toHaveBeenCalled();
    expect(outcome).toMatchObject({
      status: "backup_active", executedOnDeviceId: "phone", toolless: true,
      backupNotice: "Desktop is offline — answered on this iPhone without tools.",
    });
  });

  it("fails over to the phone backup when the desktop drops mid-turn", async () => {
    const outcome = await executeRoleWithBackup("default", "Hi", routing("default", {
      primary: { deviceId: "desk", model: desktopModel }, backup: { deviceId: "phone", model: tiny },
    }), [desktop(), phone()], {}, {
      executeRemote: async () => { throw new HarnessRpcError("Hermes role turn timed out."); },
      executeLocal: async () => reply("phone", tiny, "Hello."),
    });
    expect(outcome).toMatchObject({ status: "backup_active", toolless: true, backupNotice: "Desktop became unreachable — answered on this iPhone without tools." });
  });

  it("fails closed with the unavailable notice when no backup is configured", async () => {
    const executeLocal = vi.fn();
    const outcome = await executeRoleWithBackup("default", "Hi", routing("default", {
      primary: { deviceId: "desk", model: desktopModel },
    }), [desktop("offline"), phone()], {}, { executeRemote: vi.fn(), executeLocal });
    expect(executeLocal).not.toHaveBeenCalled();
    expect(outcome).toMatchObject({ status: "unavailable", reason: "primary_offline", notice: "Desktop is offline. No backup host is configured — waiting until it is available." });
  });

  it("does not use an unqualified phone backup", async () => {
    const unqualified = evaluateTinyModelHost(nativeStatus({ qualification: "unqualified" }), gate);
    const executeLocal = vi.fn();
    const outcome = await executeRoleWithBackup("default", "Hi", routing("default", {
      primary: { deviceId: "desk", model: desktopModel }, backup: { deviceId: "phone", model: tiny },
    }), [desktop("offline"), phone(unqualified)], {}, { executeRemote: vi.fn(), executeLocal });
    expect(executeLocal).not.toHaveBeenCalled();
    expect(outcome).toMatchObject({ status: "unavailable", reason: "backup_model_unavailable" });
    expect(outcome.status === "unavailable" && outcome.notice).toContain("Not qualified on this iPhone yet");
  });

  it("never makes the phone primary for a capable profile, even with the opt-in", () => {
    for (const toollessPrimary of [undefined, "lightweight_conversation" as const]) {
      const route = resolveRoleExecutionRoute("assistant-coder", routing("assistant-coder", {
        primary: { deviceId: "phone", model: tiny }, ...(toollessPrimary ? { toollessPrimary } : {}),
      }), [desktop(), phone()], {});
      expect(route).toMatchObject({ status: "unavailable", reason: "toolless_primary_not_allowed" });
    }
  });

  it("refuses a phone primary for a host-defined profile id, even with the opt-in", () => {
    const route = resolveRoleExecutionRoute("coder", routing("coder", {
      primary: { deviceId: "phone", model: tiny }, toollessPrimary: "lightweight_conversation",
    }), [desktop(), phone()], {});
    expect(route).toMatchObject({ status: "unavailable", reason: "toolless_primary_not_allowed", notice: expect.stringMatching(/needs Hermes tools/) });
  });

  it("requires the explicit opt-in for a lightweight phone primary", async () => {
    const withoutOptIn = resolveRoleExecutionRoute("assistant-companion", routing("assistant-companion", {
      primary: { deviceId: "phone", model: tiny },
    }), [phone()], {});
    expect(withoutOptIn).toMatchObject({ status: "unavailable", reason: "toolless_primary_not_allowed" });

    const outcome = await executeRoleWithBackup("assistant-companion", "Hi", routing("assistant-companion", {
      primary: { deviceId: "phone", model: tiny }, toollessPrimary: "lightweight_conversation",
    }), [phone()], {}, { executeRemote: vi.fn(), executeLocal: async () => reply("phone", tiny, "Hey!") });
    expect(outcome).toMatchObject({ status: "primary", toolless: true, notice: "Answered on this iPhone without tools." });
  });

  it("never sends work to another device's on-device model", () => {
    const remotePhone = { ...phone(), isLocal: false };
    const route = resolveRoleExecutionRoute("default", routing("default", {
      primary: { deviceId: "desk", model: desktopModel }, backup: { deviceId: "phone", model: tiny },
    }), [desktop("offline"), remotePhone], {});
    expect(route).toMatchObject({ status: "unavailable", reason: "backup_model_unavailable" });
  });
});
