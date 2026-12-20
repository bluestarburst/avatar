// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { HarnessAdapter, HermesModelsCommand, HermesModelsResult } from "@assistant/adapters/browser";
import type { DeviceModelCatalog } from "@assistant/core/harness-fleet";
import { LocalInferenceSettings } from "../src/components/LocalInferenceSettings.js";
import { loadLocalModelCatalog } from "../src/localModelCatalog.js";

const native = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: native.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => undefined) }));

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  native.invoke.mockReset();
});

const GiB = 1024 ** 3;

function baseStatus(overrides: Partial<HermesModelsResult> = {}): HermesModelsResult {
  return {
    status: "ok",
    version: 1,
    enabled: false,
    backend: "cuda",
    engineTag: "b12600",
    running: false,
    activeModelId: null,
    models: [],
    availableBackends: ["cuda", "cpu"],
    jobs: [],
    host: {
      os: "windows",
      arch: "x64",
      memoryKind: "dedicated",
      totalRamBytes: 64 * GiB,
      availableRamBytes: 42 * GiB,
      reservedRamBytes: 19 * GiB,
      totalVramBytes: 24 * GiB,
      availableVramBytes: 22 * GiB,
      accelerator: "NVIDIA GeForce RTX 4090",
      driver: "566.14",
      freeDiskBytes: 200 * GiB,
    },
    auto: {
      mode: "manual",
      status: "eligible",
      activeCandidateId: null,
      activeVariantId: null,
      cacheValid: false,
      recheckRecommended: false,
      reason: "Recommended Qwen3.5 4B is eligible on CUDA.",
    },
    ...overrides,
  };
}

function basePlan(overrides: Partial<HermesModelsResult> = {}): HermesModelsResult {
  return {
    status: "ok",
    version: 1,
    workload: "both",
    host: baseStatus().host,
    currentBinding: {
      mode: "manual",
      explicit: false,
      provider: null,
      modelId: null,
      backend: null,
      candidateId: null,
      variantId: null,
    },
    recommended: {
      candidateId: "qwen35-4b",
      variantId: "qwen35-4b-upstream-q8",
      modelAlias: "Qwen3.5 4B",
      parameterCount: 4_200_000_000,
      policy: "auto",
      backend: "cuda",
      modelId: "qwen3.5-4b-q8",
      servedContextTokens: 65536,
      engineInstalled: true,
      staged: true,
      requiredDownloadBytes: 0,
      memoryHeadroomBytes: 14 * GiB,
      cacheValid: false,
      eligible: true,
      blockers: [],
      metrics: {
        coldVisibleMs: 1420,
        warmVisibleMs: 180,
        toolWallMs: 390,
        warmDecodeTokPerSec: 112.4,
        peakMemoryBytes: 6 * GiB,
      },
      reason: "Fastest qualified model with a matching physical receipt on this host.",
    },
    rankedCandidates: [],
    disqualifiedCandidates: [],
    manualOptions: [
      {
        candidateId: "bonsai25-27b",
        variantId: "bonsai25-prism-mtp-q8",
        modelAlias: "Bonsai 2.5 27B",
        parameterCount: 27_000_000_000,
        policy: "manual",
        backend: "cuda",
        modelId: "bonsai2.5-27b-mtp",
        servedContextTokens: 65536,
        engineInstalled: true,
        staged: false,
        requiredDownloadBytes: 18 * GiB,
        memoryHeadroomBytes: 3 * GiB,
        eligible: true,
        blockers: ["policy_not_auto", "weights_not_staged"],
        metrics: {
          coldVisibleMs: 3100,
          warmVisibleMs: 420,
          toolWallMs: 780,
          warmDecodeTokPerSec: 48.2,
          peakMemoryBytes: 19 * GiB,
        },
        reason: "27.0B model is manual opt-in in the qualification catalog; requires 18.0 GB download.",
      },
      {
        candidateId: "inkling2-mini",
        variantId: "inkling2-upstream-q8",
        modelAlias: "Inkling 2 Mini",
        parameterCount: 26_400_000_000,
        policy: "manual",
        backend: "cuda",
        modelId: "inkling-2-mini",
        servedContextTokens: 65536,
        engineInstalled: true,
        staged: true,
        requiredDownloadBytes: 0,
        memoryHeadroomBytes: 2 * GiB,
        eligible: true,
        blockers: ["policy_not_auto"],
        metrics: {
          coldVisibleMs: 3400,
          warmVisibleMs: 460,
          toolWallMs: 810,
          warmDecodeTokPerSec: 44.0,
          peakMemoryBytes: 20 * GiB,
        },
        reason: "26.4B manual opt-in model with tight VRAM headroom.",
      },
    ],
    cacheValid: false,
    reason: "Recommended Qwen3.5 4B (cuda) for this windows/x64 host.",
    ...overrides,
  };
}

describe("loadLocalModelCatalog", () => {
  it("advertises live Ollama tags independently of the selected Hermes backend", async () => {
    const previous = Object.getOwnPropertyDescriptor(window, "__TAURI_INTERNALS__");
    Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {}, configurable: true });
    native.invoke.mockImplementation(async (command, options) => {
      if (command !== "assistant_desktop_ollama_status") throw new Error("Unexpected native request");
      return { provider: options?.inventoryOnly ? "ollama" : "external", installed: true, serverReachable: true,
        models: [options?.inventoryOnly ? "qwen3.5:4b" : "llama-runtime-model"], status: "ready" };
    });
    try {
      const catalog = await loadLocalModelCatalog({ deviceId: "windows" });
      expect(catalog.connections).toContainEqual(expect.objectContaining({ connectionId: "ollama",
        models: expect.arrayContaining([expect.objectContaining({ model: "qwen3.5:4b", ready: true })]),
      }));
      expect(catalog.connections.flatMap(connection => connection.models.map(model => model.model)))
        .not.toContain("llama-runtime-model");
    } finally {
      if (previous) Object.defineProperty(window, "__TAURI_INTERNALS__", previous);
      else Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
    }
  });

  it("queries local_runtime_status in parallel, keeps llamacpp separate from Ollama, and survives older hosts", async () => {
    const manage = vi.fn(async (command: HermesModelsCommand): Promise<HermesModelsResult> => {
      if (command.operation === "status") {
        return {
          status: "ok",
          capability: { version: 1, management: true, taskDispatch: true },
          connections: [
            { id: "llamacpp", provider: "llamacpp", name: "Hermes built-in", authentication: "local", configured: true, health: "signed_in", models: ["qwen3.5-4b-q8"] },
            { id: "ollama", provider: "ollama", name: "Ollama", authentication: "local", configured: true, health: "configured", models: ["qwen3.5:0.8b"] },
          ],
        };
      }
      if (command.operation === "local_runtime_status") {
        return baseStatus({ running: true, activeModelId: "qwen3.5-4b-q8", auto: { mode: "auto", status: "ready", activeCandidateId: "qwen35-4b", activeVariantId: "qwen35-4b-upstream-q8", cacheValid: true, recheckRecommended: false, reason: "Ready on RTX 4090." } });
      }
      throw new Error(`Unexpected op: ${command.operation}`);
    });

    const catalog = await loadLocalModelCatalog({
      deviceId: "win-desktop",
      manageModels: manage,
      ollamaStatus: async () => ({
        provider: "ollama",
        installed: true,
        serverReachable: true,
        status: "ready",
        models: ["qwen3.5:0.8b"],
        selectedModel: "qwen3.5:0.8b",
        recommendedModel: "qwen3.5:0.8b",
        systemMemoryGb: 64,
      }),
    });

    expect(manage.mock.calls.map(([cmd]) => cmd.operation).sort()).toEqual(["local_runtime_status", "status"]);
    expect(catalog.localRuntime).toMatchObject({
      supported: true,
      running: true,
      mode: "auto",
      autoStatus: "ready",
      backend: "cuda",
      activeModelId: "qwen3.5-4b-q8",
    });
    const llamacpp = catalog.connections.find((c) => c.connectionId === "llamacpp");
    expect(llamacpp?.models).toEqual([{ model: "qwen3.5-4b-q8", ready: true }]);

    const legacyCatalog = await loadLocalModelCatalog({
      deviceId: "older-desktop",
      manageModels: async (command) => {
        if (command.operation === "local_runtime_status") throw new Error("Unknown operation");
        return {
          status: "ok",
          capability: { version: 1, management: true, taskDispatch: true },
          connections: [
            { id: "ollama", provider: "ollama", name: "Ollama", authentication: "local", configured: true, health: "configured", models: ["qwen3.5:0.8b"] },
          ],
        };
      },
      ollamaStatus: async () => null,
    });
    expect(legacyCatalog.localRuntime).toBeUndefined();
    expect(legacyCatalog.connections).toHaveLength(1);
  });
});

describe("LocalInferenceSettings", () => {
  it("shows hardware fit, engine status, Auto metrics, omits manual option cards, and requires explicit confirmation before replacing an explicit binding", async () => {
    const user = userEvent.setup();
    const onApplied = vi.fn();
    let replaced = false;
    const commands: HermesModelsCommand[] = [];
    const manage = vi.fn(async (command: HermesModelsCommand): Promise<HermesModelsResult> => {
      commands.push(command);
      if (command.operation === "local_runtime_status") {
        return baseStatus(replaced
          ? { running: true, activeModelId: "qwen3.5-4b-q8", auto: { mode: "auto", status: "ready", activeCandidateId: "qwen35-4b", activeVariantId: "qwen35-4b-upstream-q8", cacheValid: true, recheckRecommended: false, reason: "Auto active." } }
          : {});
      }
      if (command.operation === "local_runtime_auto_plan") {
        return basePlan({
          currentBinding: replaced
            ? { mode: "auto", explicit: false, provider: "llamacpp", modelId: "qwen3.5-4b-q8", backend: "cuda", candidateId: "qwen35-4b", variantId: "qwen35-4b-upstream-q8" }
            : { mode: "manual", explicit: true, provider: "anthropic", modelId: "claude-opus-5", backend: null, candidateId: null, variantId: null },
        });
      }
      if (command.operation === "local_runtime_auto_apply") {
        if (!command.allowReplaceExplicit) {
          return {
            status: "unavailable",
            code: "explicit_binding_preserved",
            reason: "An explicit model binding is configured.",
            currentBinding: { mode: "manual", explicit: true, provider: "anthropic", modelId: "claude-opus-5", backend: null, candidateId: null, variantId: null },
          };
        }
        replaced = true;
        return { status: "ok", state: "applied", backend: "cuda", modelId: "qwen3.5-4b-q8", effectiveContext: 65536 };
      }
      return { status: "ok" };
    });

    render(<LocalInferenceSettings mode="host" harness={{ manageModels: manage } as unknown as HarnessAdapter} onApplied={onApplied} />);

    expect(await screen.findByText(/NVIDIA GeForce RTX 4090/)).toBeTruthy();
    expect(screen.getByText(/19\.0 GB OS reserve/)).toBeTruthy();
    expect(screen.getByText(/Manual mode · CUDA \(b12600\)/)).toBeTruthy();
    expect(screen.queryByText(/anthropic\/claude-opus-5/)).toBeNull();
    expect(screen.getByText(/112\.4 tok\/s/)).toBeTruthy();
    expect(screen.queryByText(/Bonsai 2\.5 27B/)).toBeNull();
    // Auto shows no extra candidate cards; the llama.cpp engine card lists models.
    expect(screen.queryByText(/Inkling 2 Mini/)).toBeNull();
    expect(screen.queryByText("Other qualified models")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Apply Auto recommendation" }));
    expect(await screen.findByText("Replace explicit model selection?")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Keep current model" }));
    expect(commands.filter((c) => c.operation === "local_runtime_auto_apply" && c.allowReplaceExplicit)).toHaveLength(0);

    await user.click(screen.getByRole("button", { name: "Apply Auto recommendation" }));
    await user.click(await screen.findByRole("button", { name: "Replace with Auto" }));

    await waitFor(() => expect(onApplied).toHaveBeenCalledOnce());
    expect(commands).toContainEqual({
      operation: "local_runtime_auto_apply",
      workload: "both",
      allowDownload: true,
      allowReplaceExplicit: true,
    });
    expect(await screen.findByText(/Auto applied qwen3\.5-4b-q8 on CUDA \(64K context\)\./)).toBeTruthy();
  });

  it("explains the tradeoff for larger qualified Auto candidates beside the recommendation", async () => {
    const recommended = basePlan().recommended!;
    const bonsai = {
      ...basePlan().manualOptions![0],
      policy: "auto" as const,
      staged: true,
      requiredDownloadBytes: 0,
      blockers: [],
      metrics: { coldVisibleMs: 727, warmVisibleMs: 331, toolWallMs: 4326, warmDecodeTokPerSec: 146.9, peakMemoryBytes: 11 * GiB },
    };
    const manage = vi.fn(async (command: HermesModelsCommand): Promise<HermesModelsResult> => {
      if (command.operation === "local_runtime_status") return baseStatus();
      if (command.operation === "local_runtime_auto_plan") {
        return basePlan({ rankedCandidates: [recommended, bonsai], manualOptions: [] });
      }
      return { status: "ok" };
    });

    render(<LocalInferenceSettings mode="host" harness={{ manageModels: manage } as unknown as HarnessAdapter} />);
    const list = await screen.findByRole("list", { name: "Other qualified Auto candidates" });
    expect(list.textContent).toContain("Bonsai 2.5 27B");
    expect(list.textContent).toContain("27B");
    expect(list.textContent).toContain("146.9 tok/s");
    expect(list.textContent).toContain("peak 11.0 GB");
    expect(list.textContent).not.toContain("Qwen3.5 4B");
    expect(screen.getByText("Auto recommendation · Qwen3.5 4B")).toBeTruthy();
    expect(screen.queryByRole("list", { name: "Manual local inference options" })).toBeNull();
  });

  it("shows exact blockers when no Auto candidate qualifies", async () => {
    const manage = vi.fn(async (command: HermesModelsCommand): Promise<HermesModelsResult> => {
      if (command.operation === "local_runtime_status") {
        return baseStatus({
          auto: { mode: "manual", status: "no_candidate", activeCandidateId: null, activeVariantId: null, cacheValid: false, recheckRecommended: false, reason: "No candidate fits." },
        });
      }
      if (command.operation === "local_runtime_auto_plan") {
        return basePlan({
          recommended: null,
          disqualifiedCandidates: [{
            candidateId: "qwen35-4b",
            variantId: "qwen35-4b-upstream-q8",
            modelAlias: "Qwen3.5 4B",
            parameterCount: 4_200_000_000,
            policy: "auto",
            backend: "cuda",
            modelId: "qwen3.5-4b-q8",
            eligible: false,
            blockers: ["insufficient_vram", "insufficient_disk"],
          }, {
            candidateId: "bonsai25-27b",
            variantId: "bonsai25-prism-mtp-q8",
            modelAlias: "Bonsai 2.5 27B",
            parameterCount: 27_000_000_000,
            policy: "auto",
            backend: "cuda",
            modelId: null,
            eligible: false,
            blockers: ["exceeds_auto_resource_envelope", "unmapped_managed_artifact"],
          }],
          reason: "No qualified Auto model fits available VRAM and disk.",
        });
      }
      return { status: "ok" };
    });

    render(<LocalInferenceSettings mode="host" harness={{ manageModels: manage } as unknown as HarnessAdapter} />);
    expect(await screen.findByText("No Auto candidate qualified")).toBeTruthy();
    expect(screen.getByText(/Not enough free GPU VRAM; Not enough free disk space for weights/)).toBeTruthy();
    expect(screen.getByText(/Measured peak memory exceeds this host's Auto capacity after the RAM reserve and GPU margin; The pinned Hermes managed catalog has no artifact matching the qualified preset/)).toBeTruthy();
    expect(screen.queryByText(/~8B/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Apply Auto recommendation" })).toBeNull();
  });

  it("runs idle-boundary recheck with downgrade guidance and explicit install/select controls", async () => {
    const user = userEvent.setup();
    const onApplied = vi.fn();
    const manage = vi.fn(async (command: HermesModelsCommand): Promise<HermesModelsResult> => {
      if (command.operation === "local_runtime_status") {
        return baseStatus({
          models: [{ modelId: "qwen3.5-4b-q8", sizeBytes: 5 * GiB, loaded: true }],
          auto: { mode: "auto", status: "stale", activeCandidateId: "qwen35-9b", activeVariantId: "qwen35-9b-q8", cacheValid: false, recheckRecommended: true, reason: "Memory pressure detected." },
        });
      }
      if (command.operation === "local_runtime_auto_plan") return basePlan();
      if (command.operation === "local_runtime_auto_recheck") {
        return {
          status: "ok",
          fitOk: false,
          memoryHeadroomBytes: 512 * 1024 ** 2,
          recommendedDowngrade: {
            candidateId: "qwen35-4b",
            variantId: "qwen35-4b-upstream-q8",
            modelAlias: "Qwen3.5 4B",
            parameterCount: 4_200_000_000,
            policy: "auto",
            backend: "cuda",
            modelId: "qwen3.5-4b-q8",
            eligible: true,
            blockers: [],
          },
          reason: "Available memory dropped below the active preset envelope.",
        };
      }
      if (command.operation === "local_runtime_install") return { status: "ok", jobId: null };
      if (command.operation === "local_runtime_select") {
        return { status: "ok", backend: command.backend, modelId: command.modelId, effectiveContext: 65536 };
      }
      return { status: "ok" };
    });

    render(<LocalInferenceSettings mode="host" harness={{ manageModels: manage } as unknown as HarnessAdapter} onApplied={onApplied} />);
    await screen.findByText("Memory or qualification recheck recommended");
    await user.click(screen.getAllByRole("button", { name: "Recheck fit" })[0]!);
    expect(await screen.findByText("Memory pressure detected")).toBeTruthy();
    expect(screen.getByText(/Recommended downgrade: Qwen3\.5 4B/)).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Install engine" }));
    expect(await screen.findByText("CUDA engine is already installed.")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Use model" }));
    await waitFor(() => expect(onApplied).toHaveBeenCalledOnce());
    expect(manage).toHaveBeenCalledWith({ operation: "local_runtime_select", backend: "cuda", modelId: "qwen3.5-4b-q8" });
  });

  it("renders read-only unsupported notice with zero install controls on unsupported hosts", async () => {
    const manage = vi.fn(async () => ({
      status: "unsupported" as const,
      reason: "No pinned Hermes local engine supports this host",
    }));

    render(<LocalInferenceSettings mode="host" harness={{ manageModels: manage } as unknown as HarnessAdapter} />);
    expect(await screen.findByText("No pinned Hermes local engine supports this host")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Install/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Download/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Apply Auto/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Use model/ })).toBeNull();
  });

  it("keeps local inference controls available alongside read-only remote status", async () => {
    const manage = vi.fn(async (command: HermesModelsCommand): Promise<HermesModelsResult> => {
      if (command.operation === "local_runtime_status") return baseStatus({});
      if (command.operation === "local_runtime_auto_plan") return basePlan({});
      return { status: "ok" };
    });
    const readyCatalog: DeviceModelCatalog = {
      version: 1,
      deviceId: "studio-pc",
      connections: [],
      localRuntime: {
        supported: true,
        running: true,
        mode: "auto",
        autoStatus: "ready",
        backend: "cuda",
        engineTag: "b12600",
        activeModelId: "qwen3.5-4b-q8",
        accelerator: "NVIDIA GeForce RTX 4090",
        memoryKind: "dedicated",
        totalRamBytes: 64 * GiB,
        availableRamBytes: 40 * GiB,
        totalVramBytes: 24 * GiB,
        reason: "Recommended Qwen3.5 4B (cuda) is serving.",
      },
    };
    const { rerender } = render(
      <>
        <LocalInferenceSettings mode="host" harness={{ manageModels: manage } as unknown as HarnessAdapter} />
        <LocalInferenceSettings
          mode="client"
          pairedHost={{
            hostDeviceId: "studio-pc",
            hostDisplayName: "Studio PC",
            online: true,
            loadCatalog: async () => readyCatalog,
          }}
        />
      </>,
    );

    expect(await screen.findByText(/Recommended Qwen3\.5 4B \(cuda\) is serving\./)).toBeTruthy();
    expect(screen.getByText(/Model: qwen3\.5-4b-q8/)).toBeTruthy();
    const remote = screen.getByRole("region", { name: "Remote inference status" });
    expect(within(remote).queryByRole("button", { name: /Install|Download|Apply|Use model|Recheck/ })).toBeNull();

    rerender(
      <>
        <LocalInferenceSettings mode="host" harness={{ manageModels: manage } as unknown as HarnessAdapter} />
        <LocalInferenceSettings
          mode="client"
          pairedHost={{ hostDeviceId: "studio-pc", hostDisplayName: "Studio PC", online: false }}
        />
      </>,
    );
    expect(await screen.findByText(/Studio PC is offline/)).toBeTruthy();
    const local = screen.getByRole("region", { name: "Local inference settings" });
    expect(within(local).getByText(/NVIDIA GeForce RTX 4090/)).toBeTruthy();

    rerender(
      <>
        <LocalInferenceSettings mode="host" harness={{ manageModels: manage } as unknown as HarnessAdapter} />
        <LocalInferenceSettings
          mode="client"
          pairedHost={{
            hostDeviceId: "older-pc",
            hostDisplayName: "Older PC",
            online: true,
            loadCatalog: async () => ({ version: 1, deviceId: "older-pc", connections: [] }),
          }}
        />
      </>,
    );
    expect(await screen.findByText(/does not report Hermes-managed local inference status yet/)).toBeTruthy();
    expect(within(remote).queryByRole("button", { name: /Install|Download|Apply|Use model|Recheck/ })).toBeNull();
  });
});
