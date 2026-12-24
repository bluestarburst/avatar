import { afterEach, expect, it, vi } from "vitest";
import type { DeviceRuntimeSnapshot, HarnessEventEnvelope } from "@assistant/core/browser";
import type { DesktopHistoryReplication } from "../src/replicatedHistory/desktopHistoryReplication.js";
import { createConnectedDeviceRuntimePublisher } from "../src/remoteHarnessHostController.js";
import { createDeviceRuntimeHost } from "../src/settings/deviceRuntimeHost.js";
import type { NativeOllamaProgress } from "../src/tauriBridge.js";

const native = vi.hoisted(() => ({
  vramBudget: vi.fn(),
  ollama: vi.fn(),
  deleteModel: vi.fn(),
  capabilities: vi.fn(),
  hostFacts: vi.fn(),
  listeners: new Map<string, (event: { payload: NativeOllamaProgress }) => void>(),
}));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: async (command: string, args?: { model?: string; maxVramPercent?: number }) => {
    if (command === "assistant_desktop_ollama_status") return native.ollama();
    if (command === "assistant_desktop_ollama_delete_model") return native.deleteModel(args?.model);
    if (command === "assistant_desktop_ollama_residency") return false;
    if (command === "assistant_desktop_runtime_installations") return [];
    if (command === "assistant_desktop_device_capabilities") return native.capabilities();
    if (command === "assistant_desktop_host_facts") return native.hostFacts();
    if (command === "assistant_desktop_vram_budget") return native.vramBudget(args);
    return null;
  },
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (event: string, callback: (event: { payload: NativeOllamaProgress }) => void) => {
    native.listeners.set(event, callback);
    return () => native.listeners.delete(event);
  },
}));

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); native.capabilities.mockReset(); native.hostFacts.mockReset(); });

it("fans native progress out to connected enrolled peers and signs each distinct durable state once", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("window", { __TAURI_INTERNALS__: {} });
  const sent: HarnessEventEnvelope[] = [];
  const publish = createConnectedDeviceRuntimePublisher({
    hostDeviceId: "desktop-host", authorityEpoch: () => "host-epoch",
    connectedDeviceIds: () => ["desktop-one", "desktop-two", "revoked", "unknown"],
    enrolledDevices: async () => [
      { deviceId: "desktop-one" }, { deviceId: "desktop-two" }, { deviceId: "offline" },
      { deviceId: "revoked", revokedAt: "2026-12-07" },
    ],
    send: async event => { sent.push(event); },
  });
  let installedModels: string[] = [];
  native.ollama.mockImplementation(() => ({
    provider: "ollama", installed: true, serverReachable: true, models: installedModels, status: "ready",
  }));
  const rows: Array<{ kind: "device_runtime_state"; deviceId: string; snapshot: DeviceRuntimeSnapshot }> = [];
  const put = vi.fn(async (snapshot: DeviceRuntimeSnapshot) => {
    rows.splice(0, rows.length, { kind: "device_runtime_state", deviceId: snapshot.deviceId, snapshot });
  });
  const replica = {
    store: { deviceRuntimeStates: async () => rows, putDeviceRuntimeState: put },
    notifyChanged: vi.fn(),
  } as unknown as DesktopHistoryReplication;
  const options = {
    deviceId: "desktop-host", allowPreparation: () => true,
    readDeviceView: async () => ({
      engines: [], installedModels, hardware: { ramBytes: null, vramBytes: null, gpu: null }, voiceModel: "pocket" as const,
    }),
    manageModels: async () => ({ status: "ok" as const }), setVoiceModel: vi.fn(),
    publish, replica: () => replica, committed: async () => undefined,
  };
  let host = createDeviceRuntimeHost(options);
  let stop = host.start();
  try {
    await vi.advanceTimersByTimeAsync(250);
    expect(put).toHaveBeenCalledTimes(1);
    host.changed();
    await vi.advanceTimersByTimeAsync(250);
    expect(put).toHaveBeenCalledTimes(1);

    stop();
    host = createDeviceRuntimeHost(options);
    stop = host.start();
    await vi.advanceTimersByTimeAsync(250);
    expect(put).toHaveBeenCalledTimes(1);

    const progress = (completed: number, status = "pulling") => native.listeners.get("assistant://ollama-progress")!({
      payload: { model: "qwen", status, completed, total: 100 },
    });
    progress(10);
    progress(30);
    progress(60);
    expect((await host.read()).activeDownload).toMatchObject({ completed: 60, phase: "downloading" });
    await vi.advanceTimersByTimeAsync(250);
    expect(sent.filter(event => event.event === "device.download.progress").map(event => [event.targetDeviceId, event.payload]))
      .toEqual([
        ["desktop-one", expect.objectContaining({ completed: 10 })],
        ["desktop-two", expect.objectContaining({ completed: 10 })],
        ["desktop-one", expect.objectContaining({ completed: 60 })],
        ["desktop-two", expect.objectContaining({ completed: 60 })],
      ]);
    expect(put).toHaveBeenCalledTimes(1);

    installedModels = ["qwen"];
    progress(100, "success");
    await vi.advanceTimersByTimeAsync(250);
    expect(sent.filter(event => event.event === "device.download.progress" && (event.payload as { phase?: string }).phase === "ready"))
      .toHaveLength(2);
    expect((await host.read()).activeDownload).toBeNull();
    expect(put).toHaveBeenCalledTimes(2);
    expect(rows[0]?.snapshot).toMatchObject({ installedModels: ["qwen"] });
    expect(rows[0]?.snapshot).not.toHaveProperty("activeDownload");
  } finally {
    stop();
  }
});

it("removes an Ollama model, clears matching activeDownload, broadcasts change, and updates the signed replica", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("window", { __TAURI_INTERNALS__: {} });
  const sent: HarnessEventEnvelope[] = [];
  const publish = createConnectedDeviceRuntimePublisher({
    hostDeviceId: "desktop-host", authorityEpoch: () => "host-epoch",
    connectedDeviceIds: () => ["desktop-one"],
    enrolledDevices: async () => [{ deviceId: "desktop-one" }],
    send: async event => { sent.push(event); },
  });
  let installedModels = ["qwen4:35b-a3b", "avatar-qwen4-35b-a3b:0123456789ab-64k"];
  let availableStorageBytes = 50_000_000_000;
  native.ollama.mockImplementation(() => ({
    provider: "ollama", installed: true, serverReachable: true, models: installedModels,
    status: "ready", availableStorageBytes,
  }));
  native.deleteModel.mockImplementation((model: string) => {
    expect(model).toBe("qwen4:35b-a3b");
    const removed = [...installedModels];
    installedModels = [];
    availableStorageBytes = 87_000_000_000;
    return {
      removed,
      status: {
        provider: "ollama", installed: true, serverReachable: true, models: installedModels,
        recommendedModel: "qwen3.5:0.8b", selectedModel: "qwen3.5:0.8b", status: "available",
        systemMemoryGb: 64, availableStorageBytes,
      },
    };
  });
  const rows: Array<{ kind: "device_runtime_state"; deviceId: string; snapshot: DeviceRuntimeSnapshot }> = [];
  const put = vi.fn(async (snapshot: DeviceRuntimeSnapshot) => {
    rows.splice(0, rows.length, { kind: "device_runtime_state", deviceId: snapshot.deviceId, snapshot });
  });
  const replica = {
    store: { deviceRuntimeStates: async () => rows, putDeviceRuntimeState: put },
    notifyChanged: vi.fn(),
  } as unknown as DesktopHistoryReplication;
  const host = createDeviceRuntimeHost({
    deviceId: "desktop-host", allowPreparation: () => true,
    readDeviceView: async () => ({
      engines: [], installedModels, hardware: { ramBytes: null, vramBytes: null, gpu: null }, voiceModel: "pocket" as const,
    }),
    manageModels: async () => ({ status: "ok" as const }), setVoiceModel: vi.fn(),
    publish, replica: () => replica, committed: async () => undefined,
  });
  const stop = host.start();
  try {
    await vi.advanceTimersByTimeAsync(250);
    expect(put).toHaveBeenCalledTimes(1);
    native.listeners.get("assistant://ollama-progress")!({
      payload: { model: "qwen4:35b-a3b", status: "pulling", completed: 10, total: 100 },
    });
    expect((await host.read()).activeDownload).toMatchObject({ model: "qwen4:35b-a3b" });

    const result = await host.removeModel("qwen4:35b-a3b");
    expect(result.removed).toEqual(["qwen4:35b-a3b", "avatar-qwen4-35b-a3b:0123456789ab-64k"]);
    expect(result.snapshot.ollama?.models).toEqual([]);
    expect(result.snapshot.ollama?.availableStorageBytes).toBe(87_000_000_000);
    expect(result.snapshot.activeDownload).toBeNull();
    expect(put).toHaveBeenCalledTimes(2);
    expect(rows[0]?.snapshot.ollama?.models).toEqual([]);
    expect(sent.filter(event => event.event === "device.runtimes.changed").at(-1)?.payload).toMatchObject({
      ollama: { models: [], availableStorageBytes: 87_000_000_000 },
    });
  } finally {
    stop();
  }
});

it("publishes CPU architecture from native capabilities into synced device runtime hardware", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("window", { __TAURI_INTERNALS__: {} });
  native.ollama.mockReturnValue({
    provider: "ollama", installed: true, serverReachable: true, models: ["qwen3.5:9b"],
    status: "ready", systemMemoryGb: 64, availableStorageBytes: 250_000_000_000,
  });
  native.capabilities.mockReturnValue({
    arch: "x86_64",
    gpu: "NVIDIA GeForce RTX 4090",
  });
  const rows: Array<{ kind: "device_runtime_state"; deviceId: string; snapshot: DeviceRuntimeSnapshot }> = [];
  const put = vi.fn(async (snapshot: DeviceRuntimeSnapshot) => {
    rows.splice(0, rows.length, { kind: "device_runtime_state", deviceId: snapshot.deviceId, snapshot });
  });
  const replica = {
    store: { deviceRuntimeStates: async () => rows, putDeviceRuntimeState: put },
    notifyChanged: vi.fn(),
  } as unknown as DesktopHistoryReplication;
  const host = createDeviceRuntimeHost({
    deviceId: "desktop-host", allowPreparation: () => true,
    readDeviceView: async () => ({
      engines: [], installedModels: ["qwen3.5:9b"],
      hardware: { ramBytes: 64 * 1024 ** 3, vramBytes: 24 * 1024 ** 3, gpu: null, memoryKind: "dedicated" as const },
      voiceModel: "pocket" as const,
    }),
    manageModels: async () => ({ status: "ok" as const }), setVoiceModel: vi.fn(),
    publish: async () => undefined, replica: () => replica, committed: async () => undefined,
  });
  const stop = host.start();
  try {
    await vi.advanceTimersByTimeAsync(250);
    expect(put).toHaveBeenCalledTimes(1);
    expect(rows[0]?.snapshot.hardware).toEqual({
      ramBytes: 64 * 1024 ** 3,
      vramBytes: 24 * 1024 ** 3,
      gpu: "NVIDIA GeForce RTX 4090",
      memoryKind: "dedicated",
      arch: "x86_64",
    });
  } finally {
    stop();
  }
});

it("saves a host GPU memory cap natively and reads it back into the snapshot", async () => {
  vi.stubGlobal("window", { __TAURI_INTERNALS__: {} });
  let percent: number | undefined;
  native.ollama.mockImplementation(() => null);
  native.vramBudget.mockImplementation((args?: { maxVramPercent?: number }) => {
    if (args?.maxVramPercent !== undefined) percent = args.maxVramPercent;
    return { maxVramPercent: percent ?? 75 };
  });
  const host = createDeviceRuntimeHost({
    deviceId: "desktop-host", allowPreparation: () => true,
    readDeviceView: async () => ({
      engines: [], installedModels: [], voiceModel: "pocket" as const,
      hardware: { ramBytes: 64 * 1024 ** 3, vramBytes: 24 * 1024 ** 3, gpu: "RTX", memoryKind: "dedicated" as const },
      ...(percent ? { maxVramPercent: percent } : {}),
    }),
    manageModels: async () => ({ status: "ok" as const }), setVoiceModel: vi.fn(),
    publish: async () => undefined, replica: () => undefined, committed: async () => undefined,
  });
  expect((await host.read()).maxVramPercent).toBeUndefined();
  const snapshot = await host.mutate({ maxVramPercent: 60 });
  expect(native.vramBudget).toHaveBeenCalledWith({ maxVramPercent: 60 });
  expect(snapshot.maxVramPercent).toBe(60);
});

it("publishes the Apple chip, OS version and NVIDIA driver engine support depends on", async () => {
  vi.stubGlobal("window", { __TAURI_INTERNALS__: {} });
  native.ollama.mockImplementation(() => null);
  native.vramBudget.mockImplementation(() => ({ maxVramPercent: 75 }));
  const readFor = (gpu: string | null, memoryKind: "unified" | "dedicated") => createDeviceRuntimeHost({
    deviceId: "desktop-host", allowPreparation: () => true,
    readDeviceView: async () => ({
      engines: [], installedModels: [], voiceModel: "pocket" as const,
      hardware: { ramBytes: 36 * 1024 ** 3, vramBytes: null, gpu, memoryKind, arch: "aarch64" },
    }),
    manageModels: async () => ({ status: "ok" as const }), setVoiceModel: vi.fn(),
    publish: async () => undefined, replica: () => undefined, committed: async () => undefined,
  }).read();

  // Hermes reports only "Apple Silicon"; the host's own probe names the chip.
  native.hostFacts.mockReturnValue({ gpu: "Apple M4 Max", osVersion: "macOS 26.1", gpuDriver: null });
  expect((await readFor("Apple Silicon", "unified")).hardware).toMatchObject({ gpu: "Apple M4 Max", osVersion: "macOS 26.1" });
  expect((await readFor("Apple Silicon", "unified")).hardware).not.toHaveProperty("gpuDriver");

  native.hostFacts.mockReturnValue({ gpu: "NVIDIA GeForce RTX 4090", osVersion: "Windows 10.0.26300.1", gpuDriver: "NVIDIA driver 580.97, CUDA 13.0" });
  expect((await readFor("NVIDIA GeForce RTX 4090", "dedicated")).hardware).toMatchObject({
    gpu: "NVIDIA GeForce RTX 4090", osVersion: "Windows 10.0.26300.1", gpuDriver: "NVIDIA driver 580.97, CUDA 13.0",
  });
});

it("saves where the character may be at once, keeps it across a restart and never sends it to live peers", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("window", { __TAURI_INTERNALS__: {} });
  native.ollama.mockImplementation(() => null);
  type Saved = DeviceRuntimeSnapshot & { character?: { shown: boolean; activeAt: number; working: boolean } };
  const rows: Array<{ deviceId: string; snapshot: Saved }> = [];
  const replica = {
    store: {
      deviceRuntimeStates: async () => rows,
      putDeviceRuntimeState: async (snapshot: Saved) => { rows.splice(0, 1, { deviceId: snapshot.deviceId, snapshot }); },
    },
    notifyChanged: vi.fn(),
  } as unknown as DesktopHistoryReplication;
  const publish = vi.fn(async () => undefined);
  let character: Saved["character"] = { shown: true, activeAt: 5, working: false }, voiceModel: "pocket" | "omnivoice" = "pocket";
  const readDeviceView = vi.fn(async () => ({
    engines: [], installedModels: [], hardware: { ramBytes: null, vramBytes: null, gpu: null }, voiceModel,
  }));
  const options = {
    deviceId: "desktop-host", allowPreparation: () => true, readDeviceView, setVoiceModel: vi.fn(),
    manageModels: async () => ({ status: "ok" as const }), publish, replica: () => replica, committed: async () => undefined,
    character: () => character,
  };
  let host = createDeviceRuntimeHost(options), stop = host.start();
  await vi.advanceTimersByTimeAsync(250);
  expect(rows[0]!.snapshot.character).toEqual(character);

  character = { shown: true, activeAt: 5, working: true };
  await host.characterChanged();
  expect(rows[0]!.snapshot.character).toEqual(character);
  expect(readDeviceView).toHaveBeenCalledTimes(1);
  expect(publish).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(publish.mock.calls)).not.toContain("activeAt");
  stop();

  const last = character;
  character = undefined; voiceModel = "omnivoice";
  host = createDeviceRuntimeHost(options); stop = host.start();
  await vi.advanceTimersByTimeAsync(250);
  expect(rows[0]!.snapshot).toMatchObject({ voiceModel: "omnivoice", character: last });
  stop();
});
