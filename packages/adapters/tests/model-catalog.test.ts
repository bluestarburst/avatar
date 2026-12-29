import { describe, expect, it } from "vitest";
import {
  HarnessRpcClient,
  catalogHasReadyModel,
  createHarnessId,
  type AssistantTeamConfiguration,
  type HarnessCommandEnvelope,
  type HermesModelReference,
} from "@assistant/core/harness-fleet";
import { HermesHarnessCommandExecutor } from "../src/hermes/commandExecutor.js";
import { assignHermesModelPurpose, buildDeviceModelCatalog, ollamaEngineSnapshot } from "../src/hermes/modelCatalog.js";
import { RemoteHermesManagementAdapter } from "../src/hermes/remoteManagementAdapter.js";
import type { HermesManagementAdapter, HermesModelsCommand, HermesModelsResult } from "../src/hermes/managementAdapter.js";

const ref = (model: string, provider = "ollama", connectionId = provider): HermesModelReference =>
  ({ version: 1, provider, model, connectionId });
const configuration: AssistantTeamConfiguration = {
  version: 2, feature: "hermes_bot_team_v1", enabled: true, goalMaxTurns: 20, fallbacks: {}, automaticRemoteFallback: false,
  assignments: { conversation: ref("qwen3.5:0.8b"), planning: ref("qwen3.5:0.8b"), workers: ref("qwen3.5:0.8b"), vision: ref("qwen3.5:0.8b") },
};
const status: HermesModelsResult = {
  status: "ok",
  configuration,
  capability: { version: 1, management: true, taskDispatch: true },
  connections: [
    { id: "ollama", provider: "ollama", name: "Ollama", authentication: "local", configured: true, health: "configured", models: ["qwen3.5:0.8b"] },
    { id: "anthropic", provider: "anthropic", name: "Anthropic", authentication: "api_key", configured: true, health: "configured", models: ["claude-opus-5"] },
    { id: "nous", provider: "nous", name: "Nous", authentication: "oauth", configured: false, health: "disconnected", models: ["hermes-5"] },
  ],
};

describe("device model catalog", () => {
  it("projects only nonsecret, ready connections and intersects Ollama readiness", () => {
    const catalog = buildDeviceModelCatalog({
      deviceId: "mac",
      models: status,
      ollama: { ready: true, installedModels: ["qwen3.5:0.8b", "avatar-qwen3-8-27b:0123456789ab-64k"], downloadable: [{ model: "qwen3.8:27b", label: "Qwen3.8 27B" }] },
      labelFor: (model) => model.endsWith("-64k") ? "Qwen3.8 27B (64K)" : undefined,
    });
    expect(catalog.defaultChatModel).toEqual(ref("qwen3.5:0.8b"));
    expect(catalog.assignments?.workers).toEqual(ref("qwen3.5:0.8b"));
    const ollama = catalog.connections.find((entry) => entry.connectionId === "ollama")!;
    expect(ollama.models).toEqual([
      { model: "qwen3.5:0.8b", ready: true },
      { model: "avatar-qwen3-8-27b:0123456789ab-64k", ready: true, label: "Qwen3.8 27B (64K)" },
      { model: "qwen3.8:27b", ready: false, label: "Qwen3.8 27B" },
    ]);
    expect(catalogHasReadyModel(catalog, ref("claude-opus-5", "anthropic"))).toBe(true);
    expect(catalogHasReadyModel(catalog, ref("hermes-5", "nous"))).toBe(false);
    expect(JSON.stringify(catalog)).not.toMatch(/apiKey|token|secret/i);
  });

  it("marks local models unready while Ollama is stopped and covers unmanaged hosts", () => {
    const stopped = buildDeviceModelCatalog({ deviceId: "mac", models: status, ollama: { ready: false, installedModels: ["qwen3.5:0.8b"] } });
    expect(catalogHasReadyModel(stopped, ref("qwen3.5:0.8b"))).toBe(false);
    const legacy = buildDeviceModelCatalog({ deviceId: "old", models: undefined, ollama: { ready: true, installedModels: ["qwen3.5:2b"] }, legacyChatModel: "qwen3.5:2b" });
    expect(legacy.connections.map((entry) => entry.connectionId)).toEqual(["ollama"]);
    expect(legacy.defaultChatModel).toEqual(ref("qwen3.5:2b"));
    expect(catalogHasReadyModel(legacy, ref("qwen3.5:2b"))).toBe(true);
  });

  it("publishes an Ollama engine snapshot beside the unchanged connection models", () => {
    const ollama = { ready: true, installedModels: ["qwen3.5:0.8b", "qwen3.5:2b", "gemma4"], downloadable: [{ model: "qwen3.5:9b", label: "Qwen3.5 9B" }] };
    const plain = buildDeviceModelCatalog({ deviceId: "mac", models: status, ollama });
    const catalog = buildDeviceModelCatalog({ deviceId: "mac", models: status, ollama, engines: [ollamaEngineSnapshot({ ...ollama, version: "0.40.19" })] });
    expect(catalog.connections).toEqual(plain.connections);
    expect(plain.engines).toBeUndefined();
    const engine = catalog.engines![0]!;
    expect(engine).toMatchObject({ engineId: "ollama", connectionId: "ollama", state: "ready", engineVersion: "0.40.19" });
    expect(engine.families.map((family) => [family.familyId, family.variants.map((variant) => [variant.quantization, variant.status])])).toEqual([
      ["qwen3.5", [["0.8b", "installed"], ["2b", "installed"], ["9b", "available"]]],
      ["gemma4", [["latest", "installed"]]],
    ]);
    expect(ollamaEngineSnapshot({ ready: false, installedModels: ["qwen3.5:0.8b"] }).state).toBe("stopped");
  });

  it("separates llamacpp local models from Ollama downloadable tags and projects nonsecret localRuntime", () => {
    const modelsWithLlamaCpp: HermesModelsResult = {
      ...status,
      connections: [
        { id: "llamacpp", provider: "llamacpp", name: "Hermes built-in", authentication: "local", configured: true, health: "signed_in", models: ["qwen3.5-4b-q8"] },
        ...status.connections,
      ],
    };
    const runningCatalog = buildDeviceModelCatalog({
      deviceId: "win-4090",
      models: modelsWithLlamaCpp,
      ollama: { ready: true, installedModels: ["qwen3.5:0.8b"], downloadable: [{ model: "qwen3.8:27b", label: "Qwen3.8 27B" }] },
      localRuntime: {
        status: "ok",
        version: 1,
        enabled: true,
        backend: "cuda",
        engineTag: "b12600",
        running: true,
        activeModelId: "qwen3.5-4b-q8",
        models: [{ modelId: "qwen3.5-4b-q8", sizeBytes: 5_000_000_000, loaded: true }],
        localModels: [
          {
            modelId: "qwen3.5-4b-q8",
            label: "Qwen3.5 4B",
            parameterCount: 4_200_000_000,
            runtimeRevision: "b12600-29b52d398",
            servedContextTokens: 65_536,
            peakVramBytes: 4_682_940_416,
            peakRamBytes: 3_842_510_848,
            staged: true,
            policy: "auto",
          },
        ],
        availableBackends: ["cuda", "cpu"],
        host: {
          os: "windows",
          arch: "x64",
          memoryKind: "dedicated",
          totalRamBytes: 64 * 1024 ** 3,
          availableRamBytes: 40 * 1024 ** 3,
          reservedRamBytes: 19 * 1024 ** 3,
          totalVramBytes: 24 * 1024 ** 3,
          availableVramBytes: 22 * 1024 ** 3,
          accelerator: "NVIDIA GeForce RTX 4090",
          driver: "566.14",
          maxVramPercent: 60,
        },
        auto: {
          mode: "auto",
          status: "ready",
          activeCandidateId: "qwen35-4b",
          activeVariantId: "qwen35-4b-upstream-q8",
          cacheValid: true,
          recheckRecommended: false,
          reason: "Recommended Qwen3.5 4B (cuda) for this windows/x64 host.",
        },
      },
    });
    const llamacpp = runningCatalog.connections.find((entry) => entry.connectionId === "llamacpp")!;
    expect(llamacpp.models).toEqual([{ model: "qwen3.5-4b-q8", ready: true }]);
    expect(llamacpp.models.some((entry) => entry.model === "qwen3.8:27b")).toBe(false);
    expect(runningCatalog.localRuntime).toEqual({
      supported: true,
      running: true,
      mode: "auto",
      autoStatus: "ready",
      backend: "cuda",
      engineTag: "b12600",
      activeModelId: "qwen3.5-4b-q8",
      accelerator: "NVIDIA GeForce RTX 4090",
      memoryKind: "dedicated",
      totalRamBytes: 64 * 1024 ** 3,
      availableRamBytes: 40 * 1024 ** 3,
      reservedRamBytes: 19 * 1024 ** 3,
      totalVramBytes: 24 * 1024 ** 3,
      availableVramBytes: 22 * 1024 ** 3,
      maxVramPercent: 60,
      localModels: [
        {
          modelId: "qwen3.5-4b-q8",
          label: "Qwen3.5 4B",
          parameterCount: 4_200_000_000,
          runtimeRevision: "b12600-29b52d398",
          servedContextTokens: 65_536,
          peakVramBytes: 4_682_940_416,
          peakRamBytes: 3_842_510_848,
          staged: true,
          policy: "auto",
        },
      ],
      recheckRecommended: false,
      reason: "Recommended Qwen3.5 4B (cuda) for this windows/x64 host.",
    });
    expect(JSON.stringify(runningCatalog.localRuntime)).not.toMatch(/566\.14|secret|apiKey|accessToken|refreshToken|bearer|endpoint/i);

    const stoppedCatalog = buildDeviceModelCatalog({
      deviceId: "win-4090",
      models: modelsWithLlamaCpp,
      localRuntime: {
        status: "ok",
        running: false,
        backend: null,
        availableBackends: ["cuda", "cpu"],
        auto: { mode: "manual", status: "eligible", activeCandidateId: null, activeVariantId: null, cacheValid: false, recheckRecommended: false, reason: "best-quality-resident" },
      },
    });
    expect(stoppedCatalog.connections.find((entry) => entry.connectionId === "llamacpp")?.models).toEqual([
      { model: "qwen3.5-4b-q8", ready: false },
    ]);
    // An installed engine with its server stopped still routes: selecting the model starts the server.
    const idleCatalog = buildDeviceModelCatalog({
      deviceId: "win-4090",
      models: modelsWithLlamaCpp,
      localRuntime: { status: "ok", running: false, backend: "cuda", availableBackends: ["cuda", "cpu"] },
    });
    expect(idleCatalog.connections.find((entry) => entry.connectionId === "llamacpp")?.models).toEqual([
      { model: "qwen3.5-4b-q8", ready: true },
    ]);
    expect(stoppedCatalog.localRuntime).toMatchObject({
      supported: true,
      running: false,
      mode: "manual",
      autoStatus: "eligible",
      reason: "The best model that fits in this computer's memory.",
    });

    const unsupportedCatalog = buildDeviceModelCatalog({
      deviceId: "old-host",
      models: status,
      localRuntime: { status: "unsupported", reason: "No pinned Hermes local engine supports this host" },
    });
    expect(unsupportedCatalog.localRuntime).toEqual({
      supported: false,
      running: false,
      mode: "manual",
      autoStatus: "unsupported",
      reason: "No pinned Hermes local engine supports this host",
    });

    const installingCatalog = buildDeviceModelCatalog({
      deviceId: "win-4090",
      models: modelsWithLlamaCpp,
      localRuntime: {
        status: "ok",
        running: false,
        availableBackends: ["cuda", "cpu"],
        auto: {
          mode: "auto",
          status: "installing",
          activeCandidateId: "bonsai25-27b",
          activeVariantId: "bonsai25-prism-mtp-q8",
          jobId: "abcdef123456",
          cacheValid: false,
          recheckRecommended: false,
          reason: "Downloading Bonsai 2.5 27B · 2.1 / 6.97 GB",
        },
      },
    });
    expect(installingCatalog.localRuntime).toMatchObject({
      supported: true,
      running: false,
      mode: "auto",
      autoStatus: "installing",
      reason: "Downloading Bonsai 2.5 27B · 2.1 / 6.97 GB",
    });
  });
});

describe("Hermes purpose assignment", () => {
  function hermes(overrides: Partial<Record<HermesModelsCommand["operation"], HermesModelsResult>> = {}) {
    const calls: HermesModelsCommand[] = [];
    const manage = async (command: HermesModelsCommand): Promise<HermesModelsResult> => {
      calls.push(command);
      if (overrides[command.operation]) return overrides[command.operation]!;
      if (command.operation === "configure") return { ...status, configuration: command.configuration };
      return status;
    };
    return { calls, manage };
  }

  it("validates through Hermes before saving the complete configuration", async () => {
    const { calls, manage } = hermes();
    const saved = await assignHermesModelPurpose(manage, "research", ref("claude-opus-5", "anthropic"));
    expect(calls.map((call) => call.operation)).toEqual(["status", "validate", "configure"]);
    expect(saved.assignments.research).toEqual(ref("claude-opus-5", "anthropic"));
    expect(saved.assignments.workers).toEqual(configuration.assignments.workers);
  });

  it("stops at a Hermes rejection or an unconfirmed save", async () => {
    const rejected = hermes({ validate: { status: "unsupported", reason: "This model cannot call tools." } });
    await expect(assignHermesModelPurpose(rejected.manage, "coding", ref("tiny"))).rejects.toThrow("cannot call tools");
    expect(rejected.calls.map((call) => call.operation)).toEqual(["status", "validate"]);
    const unconfirmed = hermes({ configure: status });
    await expect(assignHermesModelPurpose(unconfirmed.manage, "vision", ref("qwen3.8:27b"))).rejects.toThrow("did not confirm");
  });
});

describe("remote model catalog over assistant.harness.v1", () => {
  it("reads and assigns through the target host's executor with the exact route", async () => {
    const harnessId = createHarnessId("desktop-2", "default");
    const assigned: unknown[] = [];
    const catalog = buildDeviceModelCatalog({
      deviceId: "desktop-2",
      models: status,
      localRuntime: {
        status: "ok",
        running: true,
        backend: "metal",
        engineTag: "b12600",
        activeModelId: "qwen3.5-4b-q8",
        availableBackends: ["metal", "cpu"],
        auto: { mode: "auto", status: "ready", activeCandidateId: "qwen35-4b", activeVariantId: "qwen35-4b-upstream-q8", cacheValid: true, recheckRecommended: false, reason: "Ready on Metal." },
      },
    });
    const management = {
      modelCatalog: async () => catalog,
      assignModelPurpose: async (...args: unknown[]) => { assigned.push(args); return catalog; },
    } as unknown as HermesManagementAdapter;
    const executor = new HermesHarnessCommandExecutor({
      management, hostDeviceId: "desktop-2", harnessId, profileId: "default", authorityEpoch: "authority-2",
      authorizeSender: (deviceId) => deviceId === "desktop-1",
    });
    let rpc!: HarnessRpcClient;
    rpc = new HarnessRpcClient({
      send: async (message: HarnessCommandEnvelope) => {
        const outcome = await executor.execute(message);
        queueMicrotask(() => rpc.receive(outcome.result));
      },
    });
    const adapter = new RemoteHermesManagementAdapter({
      rpc, profileId: "default",
      route: { localDeviceId: "desktop-1", targetDeviceId: "desktop-2", harnessId, authorityEpoch: "authority-2" },
    });
    await expect(adapter.modelCatalog("default")).resolves.toEqual(catalog);
    await expect(adapter.assignModelPurpose("default", "coding", ref("claude-opus-5", "anthropic"))).resolves.toEqual(catalog);
    expect(assigned).toEqual([["default", "coding", ref("claude-opus-5", "anthropic")]]);
    await expect(adapter.modelCatalog("other")).rejects.toThrow();
  });

  it("reports an older host that lacks the catalog action as an error result", async () => {
    const harnessId = createHarnessId("desktop-2", "default");
    const executor = new HermesHarnessCommandExecutor({
      management: {} as HermesManagementAdapter, hostDeviceId: "desktop-2", harnessId, profileId: "default", authorityEpoch: "authority-2",
    });
    let rpc!: HarnessRpcClient;
    rpc = new HarnessRpcClient({ send: async (message) => {
      const outcome = await executor.execute(message);
      queueMicrotask(() => rpc.receive(outcome.result));
    } });
    const adapter = new RemoteHermesManagementAdapter({
      rpc, profileId: "default",
      route: { localDeviceId: "desktop-1", targetDeviceId: "desktop-2", harnessId, authorityEpoch: "authority-2" },
    });
    await expect(adapter.modelCatalog("default")).rejects.toThrow("does not expose a model catalog");
  });
});
