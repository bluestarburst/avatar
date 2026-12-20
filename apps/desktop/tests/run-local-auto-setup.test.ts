/** @vitest-environment happy-dom */
import { describe, expect, it, vi } from "vitest";
import { runLocalAutoSetup } from "../src/onboarding/runLocalAutoSetup.js";
import type { DeviceRuntimeClient } from "../src/settings/deviceRuntimeClient.js";
import type { HermesModelsCommand, HermesModelsResult } from "@assistant/adapters/browser";

const avatarLlama = vi.hoisted(() => ({ local: false, downloaded: [] as string[], served: [] as string[] }));
vi.mock("../src/settings/avatarLlamaSetup.js", () => ({
  canRunAvatarLlama: (client: { local: boolean }) => client.local && avatarLlama.local,
  downloadAvatarLlama: async (model: string) => { avatarLlama.downloaded.push(model); },
  loadAvatarLlama: async (model: string) => { avatarLlama.served.push(model); },
}));
vi.mock("../src/settings/avatarLlamaDefaults.js", () => ({
  readAvatarLlamaDefault: () => undefined,
}));

const GIB = 1024 ** 3;

function statusOk(partial: Partial<HermesModelsResult> = {}): HermesModelsResult {
  return {
    status: "ok",
    installedBackends: ["metal"],
    availableBackends: ["metal", "cpu"],
    backend: "metal",
    running: true,
    updateAvailable: false,
    engineTag: "b12969",
    catalogModels: [],
    models: [],
    jobs: [],
    ...partial,
  } as HermesModelsResult;
}

describe("runLocalAutoSetup", () => {
  it("does not poll Hermes for already-installed downloads", async () => {
    const sent: HermesModelsCommand[] = [];
    const client = {
      deviceId: "this-computer",
      manageModels: vi.fn(async (command: HermesModelsCommand) => {
        sent.push(command);
        if (command.operation === "local_runtime_status") {
          return statusOk({
            catalogModels: [{
              id: "qwen3.5-4b",
              label: "Qwen3.5 4B",
              modelId: "Qwen3.5-4B-Q4_K_M",
              downloadedModelId: null,
              sizeBytes: 2_740_937_888,
            }],
          });
        }
        if (command.operation === "local_runtime_download" || command.operation === "local_runtime_download_browsed") {
          // Hermes already has the files — no job to own.
          return { status: "ok", jobId: null };
        }
        if (command.operation === "local_runtime_select_profile") {
          return { status: "ok" };
        }
        if (command.operation === "local_runtime_job") {
          throw new Error(`unexpected job poll: ${JSON.stringify(command)}`);
        }
        return { status: "ok" };
      }),
    } as unknown as DeviceRuntimeClient;

    const result = await runLocalAutoSetup({
      client,
      snapshot: {
        version: 1,
        deviceId: "this-computer",
        updatedAt: new Date().toISOString(),
        hardware: {
          ramBytes: 64 * GIB,
          vramBytes: 24 * GIB,
          gpu: "Test GPU",
          memoryKind: "dedicated",
        },
      } as never,
    });

    expect(result.summary.length).toBeGreaterThan(0);
    expect(sent.some(command => command.operation === "local_runtime_job")).toBe(false);
    expect(sent.some(command => command.operation === "local_runtime_select_profile")).toBe(true);
  });

  it("keeps other computers' entries in the shared Default config", async () => {
    const mac = { kind: "local" as const, deviceId: "mac", engine: "ollama", model: "qwen3.5:9b" };
    const saved: unknown[] = [];
    const client = {
      deviceId: "this-computer",
      manageModels: vi.fn(async (command: HermesModelsCommand) => command.operation === "local_runtime_status"
        ? statusOk({ catalogModels: [{ id: "qwen3.5-4b", label: "Qwen3.5 4B", modelId: "Qwen3.5-4B-Q4_K_M", downloadedModelId: null, sizeBytes: 2_740_937_888 }] })
        : { status: "ok", jobId: null }),
    } as unknown as DeviceRuntimeClient;

    await runLocalAutoSetup({
      client,
      snapshot: {
        version: 1,
        deviceId: "this-computer",
        updatedAt: new Date().toISOString(),
        hardware: { ramBytes: 64 * GIB, vramBytes: 24 * GIB, gpu: "Test GPU", memoryKind: "dedicated" },
      } as never,
      replica: {
        modelConfigs: async () => [{ kind: "model_config_put", configId: "default", name: "Default", entries: [mac] }],
        putModelConfig: async config => { saved.push(config); },
      },
    });

    const [config] = saved as Array<{ entries: Array<{ deviceId?: string }> }>;
    expect(config!.entries.at(-1)).toEqual(mac);
    expect(config!.entries.slice(0, -1).every(entry => entry.deviceId === "this-computer")).toBe(true);
    expect(config!.entries.length).toBeGreaterThan(1);
  });

  it("serves Qwen4 on Avatar llama.cpp on this computer and skips Hermes built-in when every step is Avatar", async () => {
    avatarLlama.local = true;
    avatarLlama.downloaded = [];
    avatarLlama.served = [];
    const saved: Array<{ entries: Array<{ engine?: string; model?: string }> }> = [];
    const sent: HermesModelsCommand[] = [];
    const client = {
      deviceId: "this-computer",
      local: true,
      manageModels: vi.fn(async (command: HermesModelsCommand) => {
        sent.push(command);
        return command.operation === "local_runtime_status" ? statusOk() : { status: "ok", jobId: null };
      }),
    } as unknown as DeviceRuntimeClient;
    try {
      await runLocalAutoSetup({
        client,
        snapshot: {
          version: 1, deviceId: "this-computer", updatedAt: new Date().toISOString(),
          hardware: { ramBytes: 64 * GIB, vramBytes: 24 * GIB, gpu: "Test GPU", memoryKind: "dedicated" },
        } as never,
        replica: { modelConfigs: async () => [], putModelConfig: async config => { saved.push(config as never); } },
      });
    } finally {
      avatarLlama.local = false;
    }
    expect(avatarLlama.downloaded[0]).toBe("Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS");
    expect(avatarLlama.downloaded).toHaveLength(3);
    expect(avatarLlama.served).toEqual(["Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS"]);
    expect(sent).toEqual([]);
    expect(saved[0]!.entries[0]).toMatchObject({ engine: "avatar-llama", model: "Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS" });
  });
});
