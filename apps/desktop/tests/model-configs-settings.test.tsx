// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ModelConfig } from "@assistant/core/conversation";
import { ModelConfigsSettings } from "../src/settings/ModelConfigsSettings.js";
import { autoLocalModel } from "../src/settings/deviceMemoryPlan.js";
import { deviceSettingsSnapshot, resolveLocalModel } from "../src/settings/deviceSettingsSnapshot.js";
import { applyModelRoute, ModelRouteUnavailableError, saveProfileModel } from "../src/settings/applyModelRoute.js";

afterEach(cleanup);
const gib = 1024 ** 3;
const mac = deviceSettingsSnapshot({
  engines: [{ kind: "ollama", name: "Ollama", endpoint: "http://127.0.0.1:11434", protocol: "ollama", models: ["qwen3.5:4b", "qwen3.5:27b", "qwen3.5:0.8b"] } as never],
  ramBytes: 16 * gib, memoryKind: "unified",
  envelopes: [
    { modelId: "qwen3.5:0.8b", peakRamBytes: 1 * gib },
    { modelId: "qwen3.5:4b", peakRamBytes: 4 * gib },
    { modelId: "qwen3.5:27b", peakRamBytes: 20 * gib },
  ],
  voiceModel: "omnivoice",
});

it("auto-selects the largest installed model the fit check accepts", () => {
  expect(autoLocalModel("mac", mac, ["assistant-companion", "coder", "research"])).toEqual({ kind: "local", deviceId: "mac", engine: "ollama", model: "qwen3.5:4b" });
});

it("skips QA leftovers and estimates unmeasured models against the device's memory", () => {
  const installed = ["avatar-native-goal-qa-gemma4:12b-64k", "assistant-guided-qa-20261006-4b:64k", "gemma4:12b-it-qat", "qwen3.5:9b", "qwen3.5:0.8b", "llama3.3:70b"];
  const view = deviceSettingsSnapshot({ engines: [{ kind: "ollama", name: "Ollama", endpoint: "", protocol: "ollama", models: installed } as never], ramBytes: 36 * gib, memoryKind: "unified", voiceModel: "omnivoice" });
  expect(autoLocalModel("mac", view, ["assistant-companion"])?.model).toBe("gemma4:12b-it-qat");
});

it("seeds the default config from hardware and adds a model from the picker instead of typing", async () => {
  let configs: ModelConfig[] = [];
  const listeners = new Set<() => void>();
  const replica = {
    modelConfigs: async () => configs.map(config => ({ kind: "model_config_put" as const, ...config })),
    putModelConfig: async (config: ModelConfig) => { configs = [...configs.filter(item => item.configId !== config.configId), config]; listeners.forEach(listener => listener()); },
    removeModelConfig: async () => undefined,
    profileTemplates: async () => [],
  };
  render(<ModelConfigsSettings replica={replica as never} subscribeReplica={listener => { listeners.add(listener); return () => listeners.delete(listener); }}
    replicaChanged={async () => undefined} deviceName={id => id === "mac" ? "MacBook Pro" : id}
    deviceViews={() => new Map([["mac", mac]])}
    cloudModels={async () => [{ reference: { version: 1, provider: "anthropic", model: "claude-sonnet-4-5", connectionId: "anthropic" }, label: "Claude Sonnet 4.5", connectionName: "Claude", kind: "cloud", available: true }]} />);
  await waitFor(() => expect(configs[0]?.entries).toEqual([{ kind: "local", deviceId: "mac", engine: "ollama", model: "qwen3.5:4b" }]));
  expect(screen.queryByRole("textbox", { name: "Model" })).toBeNull();
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Add model" }));
  await user.click(await screen.findByRole("option", { name: /Claude Sonnet 4.5/ }));
  await user.click(screen.getByRole("button", { name: "Save config" }));
  await waitFor(() => expect(configs[0]?.entries).toEqual([
    { kind: "local", deviceId: "mac", engine: "ollama", model: "qwen3.5:4b" },
    { kind: "cloud", provider: "anthropic", model: "claude-sonnet-4-5" },
  ]));
});

it("shows cloud models while a newly connected host loads and saves an installed model on that host", async () => {
  const user = userEvent.setup();
  let config: ModelConfig = { configId: "default", name: "Default", entries: [
    { kind: "local", deviceId: "mac", engine: "ollama", model: "qwen3.5:4b" },
  ] };
  const replica = {
    modelConfigs: async () => [{ kind: "model_config_put" as const, ...config }],
    putModelConfig: async (next: ModelConfig) => { config = next; },
    profileTemplates: async () => [],
  };
  const views = new Map([["mac", mac]]);
  const remote = deviceSettingsSnapshot({
    engines: [],
    installedModels: ["inkling-2-mini"],
    envelopes: [{ modelId: "inkling-2-mini", peakVramBytes: 20 * gib }],
    catalog: {
      version: 1, deviceId: "remote", connections: [{
        connectionId: "ollama", provider: "ollama", name: "Ollama", kind: "local", configured: true,
        models: [{ model: "qwen3.5:4b", ready: true }, { model: "gemma4:e4b", ready: false }],
      }],
    },
    voiceModel: "pocket",
  });
  let finishRemoteRead!: () => void;
  const remoteRead = new Promise<void>(resolve => { finishRemoteRead = resolve; });
  const props = {
    replica: replica as never,
    subscribeReplica: () => () => undefined,
    replicaChanged: async () => undefined,
    deviceViews: () => views,
    deviceName: (id: string) => id === "remote" ? "Windows-Host" : "MacBook Pro",
    cloudModels: async () => [{ reference: { version: 1 as const, provider: "anthropic", model: "claude-sonnet-4-5", connectionId: "anthropic" },
      label: "Claude Sonnet 4.5", connectionName: "Claude", kind: "cloud" as const, available: true }],
  };
  const { rerender } = render(<ModelConfigsSettings {...props} inventoryKey="mac" />);
  await user.click(await screen.findByRole("button", { name: "Add model" }));
  rerender(<ModelConfigsSettings {...props} inventoryKey="mac,remote" prepareDevices={async onDeviceRead => {
    onDeviceRead?.("mac", mac);
    await remoteRead;
    views.set("remote", remote);
    onDeviceRead?.("remote", remote);
    return views;
  }} />);
  expect(await screen.findByRole("option", { name: /Claude Sonnet 4.5/ })).toBeTruthy();
  expect(screen.queryByRole("group", { name: "Windows-Host · Ollama" })).toBeNull();
  finishRemoteRead();
  const host = await screen.findByRole("group", { name: "Windows-Host · Ollama" });
  expect(within(host).queryByRole("option", { name: /Gemma/ })).toBeNull();
  expect(screen.queryByRole("option", { name: /Inkling/ })).toBeNull();
  await user.click(within(host).getByRole("option", { name: /Qwen 3.5 4B/ }));
  await user.click(screen.getByRole("button", { name: "Save config" }));
  await waitFor(() => expect(config.entries[1]).toEqual({
    kind: "local", deviceId: "remote", engine: "ollama", model: "qwen3.5:4b",
  }));
});

it("uses the installed tag a config names and rejects unavailable or empty configs", async () => {
  const inkling = { kind: "local", deviceId: "pc", engine: "ollama", model: "inkling-2-mini" } as const;
  const qwen = { ...inkling, model: "qwen3.5:4b" };
  const inventory = { ...mac, engines: mac.engines.map(engine => ({ ...engine, models: [qwen.model] })) };
  const config: ModelConfig = { configId: "default", name: "Default", entries: [inkling, qwen] };
  const configure = vi.fn(async () => undefined);
  const route = () => applyModelRoute({
    store: {
      profileTemplates: async () => [],
      modelConfigs: async () => [{ kind: "model_config_put", ...config }],
    },
    conversationId: "assistant-companion",
    resolveLocal: entry => resolveLocalModel(inventory, entry.engine, entry.model),
    configure,
  });
  await expect(route()).resolves.toContain("qwen3.5:4b");
  expect(configure).toHaveBeenCalledExactlyOnceWith("assistant-companion", qwen);
  config.entries = [inkling];
  configure.mockClear();
  await expect(route()).rejects.toBeInstanceOf(ModelRouteUnavailableError);
  config.entries = [];
  await expect(route()).rejects.toBeInstanceOf(ModelRouteUnavailableError);
  expect(configure).not.toHaveBeenCalled();
});

it("asks the host for a GPU-capped Ollama copy with the profile's own cap, or none", async () => {
  const qwen = { kind: "local", deviceId: "pc", engine: "ollama", model: "qwen3.5:4b" } as const;
  const inventory = { ...mac, engines: mac.engines.map(engine => ({ ...engine, models: [qwen.model] })) };
  const template = {
    templateId: "research", displayName: "Research", description: "", instructions: "", protected: false,
    spawnDeviceIds: [], modelConfigId: "default", startingTemplate: null,
  };
  let maxVramGb: number | null | undefined = 8;
  const configure = vi.fn(async () => undefined);
  const capLocal = vi.fn(async (model: string, gb?: number) => gb == null ? model : `${model}-g${gb * 2}`);
  const route = () => applyModelRoute({
    store: {
      profileTemplates: async () => [{ kind: "profile_template_put", template: { ...template, maxVramGb } }],
      modelConfigs: async () => [{ kind: "model_config_put", configId: "default", name: "Default", entries: [qwen] }],
    },
    conversationId: "research",
    resolveLocal: entry => resolveLocalModel(inventory, entry.engine, entry.model),
    configure,
    capLocal,
  });
  await route();
  expect(capLocal).toHaveBeenCalledExactlyOnceWith(qwen.model, 8);
  expect(configure).toHaveBeenCalledExactlyOnceWith("research", { ...qwen, model: `${qwen.model}-g16` });
  for (const unset of [null, undefined]) {
    maxVramGb = unset;
    capLocal.mockClear();
    configure.mockClear();
    await route();
    // The host decides whether the computer's own budget needs a copy.
    expect(capLocal).toHaveBeenCalledExactlyOnceWith(qwen.model, undefined);
    expect(configure).toHaveBeenCalledExactlyOnceWith("research", qwen);
  }
});

const localEntry = { kind: "local" as const, deviceId: "mac", engine: "ollama", model: "qwen3.5:4b" };

function renderModelConfigs(options: {
  initial?: ModelConfig[];
  prepareDevices?: () => Promise<ReadonlyMap<string, unknown>>;
  putModelConfig?: (config: ModelConfig) => Promise<void>;
} = {}) {
  let configs = options.initial ?? [{ configId: "default", name: "Default", entries: [localEntry] }];
  const listeners = new Set<() => void>();
  const puts: ModelConfig[] = [];
  const replica = {
    modelConfigs: async () => configs.map(config => ({ kind: "model_config_put" as const, ...config })),
    putModelConfig: async (config: ModelConfig) => {
      puts.push(structuredClone(config));
      if (options.putModelConfig) await options.putModelConfig(config);
      configs = [...configs.filter(item => item.configId !== config.configId), config];
      listeners.forEach(listener => listener());
    },
    removeModelConfig: async (configId: string) => {
      configs = configs.filter(item => item.configId !== configId);
      listeners.forEach(listener => listener());
    },
    profileTemplates: async () => [],
  };
  const view = render(<ModelConfigsSettings replica={replica as never}
    subscribeReplica={listener => { listeners.add(listener); return () => listeners.delete(listener); }}
    replicaChanged={async () => undefined} deviceName={id => id}
    deviceViews={() => new Map([["mac", mac]])}
    prepareDevices={options.prepareDevices as never}
    cloudModels={async () => []} />);
  return { puts, view, readConfigs: () => configs };
}

it("creates and selects an empty config while a remote device read is still pending", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let reads = 0;
  const { puts } = renderModelConfigs({
    prepareDevices: async () => {
      reads += 1;
      await gate;
      return new Map([["mac", mac]]);
    },
  });
  const user = userEvent.setup();
  await waitFor(() => expect(reads).toBeGreaterThan(0));
  const readsBeforeCreate = reads;
  await user.click(screen.getByRole("button", { name: "New config" }));
  await waitFor(() => expect(puts.some(config => config.entries.length === 0)).toBe(true));
  expect(reads).toBe(readsBeforeCreate);
  expect((screen.getByRole("textbox", { name: "Name" }) as HTMLInputElement).value).toBe("Performance");
  expect(screen.queryByRole("alert")).toBeNull();
  await user.click(screen.getByRole("button", { name: "Delete config" }));
  await waitFor(() => expect((screen.getByRole("textbox", { name: "Name" }) as HTMLInputElement).value).toBe("Default"));
  release();
});

it("creates an empty config when the remote device read fails", async () => {
  const { puts } = renderModelConfigs({
    prepareDevices: async () => { throw new Error("The remote computer is offline."); },
  });
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "New config" }));
  await waitFor(() => expect(puts).toEqual([expect.objectContaining({ name: "Performance", entries: [] })]));
  expect((screen.getByRole("textbox", { name: "Name" }) as HTMLInputElement).value).toBe("Performance");
  expect(screen.queryByRole("alert")).toBeNull();
});

it("gives each new config its own name and returns to Default after a failed create", async () => {
  const hanging = new Map<string, () => void>();
  const { puts } = renderModelConfigs({
    initial: [
      { configId: "default", name: "Default", entries: [localEntry] },
      { configId: "performance", name: "Performance", entries: [] },
      { configId: "config-3", name: "New config", entries: [] },
    ],
    putModelConfig: config => new Promise<void>(resolve => { hanging.set(config.configId, resolve); }),
  });
  const user = userEvent.setup();
  const button = await screen.findByRole("button", { name: "New config" });
  await user.click(button);
  await user.click(button);
  expect((screen.getByRole("textbox", { name: "Name" }) as HTMLInputElement).value).toBe("New config 3");
  expect(screen.getByRole("status").textContent).toMatch(/Creating config/);
  for (const finish of hanging.values()) finish();
  await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
  const created = puts.filter(config => !["default", "performance", "config-3"].includes(config.configId));
  expect(created.map(config => config.name)).toEqual(["New config 2", "New config 3"]);
  expect(new Set(created.map(config => config.configId)).size).toBe(2);

  cleanup();
  renderModelConfigs({
    initial: [],
    putModelConfig: async () => { throw new Error("The model config could not be saved."); },
  });
  await user.click(await screen.findByRole("button", { name: "New config" }));
  await waitFor(() => {
    expect(screen.getByRole("alert").textContent).toContain("The model config could not be saved.");
    expect((screen.getByRole("textbox", { name: "Name" }) as HTMLInputElement).value).toBe("Default");
    expect(screen.queryByText("Creating config…")).toBeNull();
  });
});

it("saves a profile's route once when a message and the profile sync ask at the same time", async () => {
  // Hermes refuses a save made against a revision another save has replaced.
  let revision = 1;
  let selection = { connectionId: "ollama", model: "old" };
  const management = {
    modelStatus: vi.fn(async () => ({ selection, profileRevision: String(revision) })),
    configureModel: vi.fn(async (_profile: string, connectionId: string, model: string, expected: string) => {
      await Promise.resolve();
      if (expected !== String(revision)) throw new Error("The profile changed.");
      revision += 1;
      selection = { connectionId, model };
    }),
  };
  const entry = { kind: "cloud", provider: "anthropic", model: "claude-sonnet-4-5" } as const;
  await Promise.all([
    saveProfileModel(management, "assistant-companion", entry),
    saveProfileModel(management, "assistant-companion", entry),
  ]);
  expect(management.configureModel).toHaveBeenCalledTimes(1);
  // A failed save does not block the next one.
  management.configureModel.mockRejectedValueOnce(new Error("Hermes is not ready."));
  const next = { ...entry, model: "claude-opus-4-1" };
  await expect(saveProfileModel(management, "assistant-companion", next)).rejects.toThrow("not ready");
  await saveProfileModel(management, "assistant-companion", next);
  expect(selection).toEqual({ connectionId: "anthropic", model: "claude-opus-4-1" });
});
