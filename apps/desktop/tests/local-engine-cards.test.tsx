// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { HermesModelsCommand, HermesModelsResult } from "@assistant/adapters/browser";
import { LocalEngineCards, type ChatsUse } from "../src/settings/LocalEngineCards.js";
import { ProviderPages } from "../src/settings/ProviderPages.js";
import { backToProviders, openProvider } from "./providerPagesHarness.js";
import type { DeviceRuntimeClient } from "../src/settings/deviceRuntimeClient.js";
import { contextRange, modelProvider, variantView } from "../src/settings/engineCards.js";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
afterEach(cleanup);

const GB = 1e9;
const modelId = "Qwen3.6-27B-Q4_K_M";

function client(manageModels: (command: HermesModelsCommand) => Promise<HermesModelsResult>): DeviceRuntimeClient {
  return { deviceId: "pc", local: false, online: true, manageModels } as unknown as DeviceRuntimeClient;
}

function hermesStatus(row: Record<string, unknown>, jobs: HermesModelsResult["jobs"] = []): HermesModelsResult {
  return {
    status: "ok", backend: "cuda", engineTag: "b9000", running: true, installedBackends: ["cuda"], availableBackends: ["cuda"],
    catalogModels: [{ id: "qwen3.6-27b", label: "Qwen3.6 27B", modelId, quantization: "Q4_K_M", sizeBytes: 17 * GB,
      startWindow: 65536, nativeContext: 262144, fits: true, ...row }],
    jobs,
  };
}

async function openLlamacpp() {
  return within(await openProvider("Hermes built-in")).findByRole("listitem", { name: "Qwen3.6 27B" });
}

it("downloads with progress, pauses and resumes, and shows the model installed without selecting it", async () => {
  let downloaded = false;
  let reads = 0;
  const manage = vi.fn(async (command: HermesModelsCommand): Promise<HermesModelsResult> => {
    switch (command.operation) {
      case "local_runtime_status": return hermesStatus(downloaded ? { downloadedModelId: modelId } : {});
      case "local_runtime_download": return { status: "ok", jobId: "dl1" };
      case "local_runtime_pause": return { status: "ok", jobId: "dl1", state: "paused", doneBytes: 8.5 * GB, totalBytes: 17 * GB, modelId };
      case "local_runtime_resume": return { status: "ok", jobId: "dl1", state: "running", doneBytes: 8.5 * GB, totalBytes: 17 * GB, modelId };
      case "local_runtime_job": {
        reads += 1;
        if (reads > 2) downloaded = true;
        return { status: "ok", jobId: "dl1", state: downloaded ? "done" : "running", doneBytes: (downloaded ? 17 : 8.5) * GB, totalBytes: 17 * GB, modelId };
      }
      default: return { status: "ok" };
    }
  });
  const user = userEvent.setup();
  render(<ProviderPages><LocalEngineCards client={client(manage)} runtime={null} onSnapshot={() => undefined} /></ProviderPages>);
  const row = await openLlamacpp();
  expect(within(row).getByText("Available")).toBeTruthy();
  expect(within(row).getByText("64K–256K")).toBeTruthy();
  expect(within(row).getByText("17 GB")).toBeTruthy();
  expect(screen.getByRole("list", { name: "Hermes built-in models from Hermes catalog" })).toBeTruthy();

  await user.click(within(row).getByRole("button", { name: "Download Qwen3.6 27B" }));
  expect(manage).toHaveBeenCalledWith({ operation: "local_runtime_download", modelId });
  expect(await within(row).findByText("Downloading 50%")).toBeTruthy();
  await user.click(within(row).getByRole("button", { name: "Pause Qwen3.6 27B" }));
  expect(await within(row).findByText("Paused 50%")).toBeTruthy();
  await user.click(within(row).getByRole("button", { name: "Resume Qwen3.6 27B" }));
  expect(manage).toHaveBeenCalledWith({ operation: "local_runtime_resume", jobId: "dl1" });
  expect(await within(row).findByText("Installed", {}, { timeout: 5000 })).toBeTruthy();
  expect(within(row).getByRole("button", { name: "Remove Qwen3.6 27B" })).toBeTruthy();
  expect(manage.mock.calls.map(([command]) => command.operation)).not.toContain("local_runtime_select_profile");
}, 15_000);

it("shows a failed download with Hermes' reason and starts it again only on Retry", async () => {
  const manage = vi.fn(async (command: HermesModelsCommand): Promise<HermesModelsResult> => command.operation === "local_runtime_status"
    ? hermesStatus({}, [{ status: "ok", jobId: "dl1", kind: "model-download", state: "error", phase: "error", doneBytes: 0,
      totalBytes: 17 * GB, canPause: false, canResume: false, modelId, reason: "Hermes could not reach Hugging Face" }])
    : command.operation === "local_runtime_download" ? { status: "ok", jobId: "dl2" }
      : command.operation === "local_runtime_job" ? { status: "ok", jobId: "dl2", state: "running", doneBytes: 0, totalBytes: 17 * GB, modelId }
        : { status: "ok" });
  render(<ProviderPages><LocalEngineCards client={client(manage)} runtime={null} onSnapshot={() => undefined} /></ProviderPages>);
  const row = await openLlamacpp();
  expect(within(row).getByText("Failed")).toBeTruthy();
  expect(within(row).getByText("Hermes could not reach Hugging Face")).toBeTruthy();
  expect(manage.mock.calls.filter(([command]) => command.operation === "local_runtime_download")).toHaveLength(0);
  await userEvent.setup().click(within(row).getByRole("button", { name: "Retry Qwen3.6 27B" }));
  expect(manage).toHaveBeenCalledWith({ operation: "local_runtime_download", modelId });
  expect(await within(row).findByText("Downloading 0%")).toBeTruthy();
});

it("offers Install in the header when Hermes has no llama.cpp engine yet", async () => {
  const manage = vi.fn(async (command: HermesModelsCommand): Promise<HermesModelsResult> => command.operation === "local_runtime_status"
    ? { ...hermesStatus({}), installedBackends: [], running: false } : { status: "ok", jobId: null });
  render(<ProviderPages><LocalEngineCards client={client(manage)} runtime={null} onSnapshot={() => undefined} /></ProviderPages>);
  await openProvider("Hermes built-in");
  const card = screen.getByRole("group", { name: "Hermes built-in settings" });
  expect(await within(card).findByText("Not installed")).toBeTruthy();
  await userEvent.setup().click(within(card).getByRole("button", { name: "Install" }));
  expect(manage).toHaveBeenCalledWith({ operation: "local_runtime_install", backend: "cuda" });
});

it("offers Update when the engine is older than the qualified build and updates through Hermes' pin", async () => {
  const manage = vi.fn(async (command: HermesModelsCommand): Promise<HermesModelsResult> => command.operation === "local_runtime_status"
    ? { ...hermesStatus({}), engineTag: "b12144", updateAvailable: true }
    : command.operation === "local_runtime_update_engine" ? { status: "ok", jobId: null } : { status: "ok" });
  render(<ProviderPages><LocalEngineCards client={client(manage)} runtime={null} onSnapshot={() => undefined} /></ProviderPages>);
  await openProvider("Hermes built-in");
  const card = screen.getByRole("group", { name: "Hermes built-in settings" });
  await userEvent.setup().click(await within(card).findByRole("button", { name: "Update" }));
  expect(manage).toHaveBeenCalledWith({ operation: "local_runtime_update_engine" });
  expect(manage.mock.calls.filter(([command]) => command.operation === "local_runtime_install")).toHaveLength(0);
});

it("names publishers, context ranges and row states from engine data", () => {
  expect(modelProvider("hf.co/unsloth/Qwen3.8-27B-GGUF:UD-Q4_K_M")).toBe("Unsloth");
  expect(modelProvider("bartowski/Llama-3.2-1B-Instruct-GGUF")).toBe("bartowski");
  expect(modelProvider("hf.co/prism-ml/Ternary-Bonsai-2.5-27B-GGUF:Q2_0")).toBe("PrismML");
  expect(modelProvider("qwen3.5:4b", "Ollama library")).toBe("Ollama library");
  expect(contextRange({ contextTokens: 65536, maxContextTokens: 1048576 })).toBe("64K–1M");
  expect(contextRange({ contextTokens: 65536, maxContextTokens: 65536 })).toBe("64K");
  const variant = { variantId: "a", model: "a", status: "available" as const };
  expect(variantView(variant, [{ jobId: "j", kind: "download", state: "failed", variantId: "a", reason: "disk full" }]))
    .toEqual({ kind: "failed", reason: "disk full" });
  expect(variantView({ ...variant, status: "too-big", reason: "Needs 140 GB" })).toEqual({ kind: "blocked", label: "Too big", reason: "Needs 140 GB" });
});

it("marks the 24 GB GPU default and lists Qwen4 as needing an engine update on an old llama.cpp", async () => {
  const manage = vi.fn(async (command: HermesModelsCommand): Promise<HermesModelsResult> => command.operation === "local_runtime_status"
    ? { ...hermesStatus({}), host: { os: "windows", arch: "x86_64", memoryKind: "dedicated", totalRamBytes: 64 * 1024 ** 3, availableRamBytes: 40 * GB,
      reservedRamBytes: 0, totalVramBytes: 25_756_696_576, availableVramBytes: 20 * GB, accelerator: "RTX 4090", driver: null } }
    : { status: "ok" });
  render(<ProviderPages><LocalEngineCards client={client(manage)} runtime={null} onSnapshot={() => undefined} /></ProviderPages>);
  const advanced = await openProvider("Hermes built-in");
  expect((await screen.findByRole("note", { name: "Recommended default" })).textContent)
    .toBe("Recommended for this 24 GB GPU: Qwen4 35B-A3B");
  const qwen4 = within(advanced).getByRole("listitem", { name: "Qwen4 35B-A3B" });
  expect(within(qwen4).getByText("Recommended")).toBeTruthy();
  expect(within(qwen4).getByText("Needs update")).toBeTruthy();
  expect(within(qwen4).getByText(/b12969 or newer/)).toBeTruthy();
  await backToProviders();
  expect(screen.getByRole("button", { name: "Set it up for me" })).toBeTruthy();
});

it("runs setup for the Qwen ladder and reports the Dynamic backup plan", async () => {
  const qwen4Model = "Qwen4-35B-A3B-UD-IQ4_XS";
  const qwen35Model = "Qwen3.5-4B-Q4_K_M";
  const downloaded = new Set<string>();
  const manage = vi.fn(async (command: HermesModelsCommand): Promise<HermesModelsResult> => {
    if (command.operation === "local_runtime_status") {
      return {
        ...hermesStatus({}),
        engineTag: "b13000",
        host: {
          os: "windows", arch: "x86_64", memoryKind: "dedicated", totalRamBytes: 64 * 1024 ** 3, availableRamBytes: 40 * GB,
          reservedRamBytes: 0, totalVramBytes: 24 * 1024 ** 3, availableVramBytes: 20 * GB, accelerator: "RTX 4090", driver: null,
        },
        catalogModels: [
          { id: "qwen4", label: "Qwen4", modelId: qwen4Model, quantization: "UD-IQ4_XS", sizeBytes: 32 * GB, startWindow: 65536, nativeContext: 262144, fits: true,
            ...(downloaded.has(qwen4Model) ? { downloadedModelId: qwen4Model } : {}) },
        ],
      };
    }
    if (command.operation === "local_runtime_download" || command.operation === "local_runtime_download_browsed") {
      const modelId = command.operation === "local_runtime_download" ? command.modelId! : (command.paths?.[0]?.includes("Qwen3.5") ? qwen35Model : qwen4Model);
      downloaded.add(modelId);
      if (command.operation === "local_runtime_download_browsed" && command.paths?.some(path => path.includes("Qwen3.5"))) downloaded.add(qwen35Model);
      if (command.operation === "local_runtime_download_browsed" && command.paths?.some(path => path.includes("Qwen4"))) downloaded.add(qwen4Model);
      return { status: "ok", jobId: `job-${modelId}` };
    }
    if (command.operation === "local_runtime_job") {
      return { status: "ok", jobId: command.jobId!, state: "done", doneBytes: 1, totalBytes: 1, modelId: command.jobId!.replace(/^job-/, "") };
    }
    if (command.operation === "local_runtime_select_profile" || command.operation === "local_runtime_select") {
      return { status: "ok", modelId: qwen4Model, backend: "cuda", effectiveContext: 131072 };
    }
    return { status: "ok" };
  });
  const onAutoSetup = vi.fn(async () => undefined);
  const user = userEvent.setup();
  render(<ProviderPages><LocalEngineCards client={client(manage)} runtime={null} onSnapshot={() => undefined} onAutoSetup={onAutoSetup} /></ProviderPages>);
  await screen.findByRole("button", { name: "Set it up for me" });
  await user.click(screen.getByRole("button", { name: "Set it up for me" }));
  expect(await screen.findByText(/^Qwen4 runs on that computer\. A smaller model takes over/, {}, { timeout: 10_000 })).toBeTruthy();
  expect(onAutoSetup).toHaveBeenCalledOnce();
  expect(onAutoSetup.mock.calls[0]![0].steps.map((step: { familyId: string }) => step.familyId))
    .toEqual(["qwen4-35b-a3b", "qwen3.5-4b"]);
}, 15_000);

it("shows Strata as not installed with a link to its own install, and lists what a running server serves without downloads", async () => {
  let running = false;
  const manage = vi.fn(async (command: HermesModelsCommand): Promise<HermesModelsResult> => command.operation === "strata_status"
    ? { status: "ok", strata: running
      ? { state: "ready", endpoint: "http://127.0.0.1:8080", installUrl: "https://github.com/Niko1221/Strata#install",
        family: "inkling-2-mini", model: "inkling-2-mini", contextTokens: 65536, registered: true }
      : { state: "not-installed", installUrl: "https://github.com/Niko1221/Strata#install" } }
    : hermesStatus({}));
  const user = userEvent.setup();
  const view = render(<ProviderPages><LocalEngineCards client={client(manage)} runtime={null} onSnapshot={() => undefined} /></ProviderPages>);
  await openProvider("Strata");
  const card = screen.getByRole("group", { name: "Strata settings" });
  expect(await within(card).findByText("Not installed")).toBeTruthy();
  expect(within(card).getByRole("link", { name: "Install Strata" }).getAttribute("href")).toBe("https://github.com/Niko1221/Strata#install");
  view.unmount();

  running = true;
  render(<ProviderPages><LocalEngineCards client={client(manage)} runtime={null} onSnapshot={() => undefined} /></ProviderPages>);
  const strata = await openProvider("Strata");
  const page = within(screen.getByRole("group", { name: "Strata settings" }));
  expect(page.getByText("Running")).toBeTruthy();
  expect(page.queryByRole("link", { name: "Install Strata" })).toBeNull();
  // The plain list names only what is there to use.
  expect(within(page.getByRole("list", { name: "Your Strata models" })).getAllByRole("listitem")).toHaveLength(1);
  expect(within(within(strata).getByRole("listitem", { name: "Inkling 2 Mini" })).getByText("Installed")).toBeTruthy();
  const ling = within(strata).getByRole("listitem", { name: "Ling-3.2-Air" });
  expect(within(ling).getByText("Run in Strata")).toBeTruthy();
  expect(within(strata).queryByRole("button", { name: /^(Download|Remove) / })).toBeNull();
});

it("lets users bring their own local OpenAI-compatible engine, detect it, connect to Hermes and remove it", async () => {
  let engines: Array<Record<string, unknown>> = [];
  const manage = vi.fn(async (command: HermesModelsCommand): Promise<HermesModelsResult> => {
    if (command.operation === "local_engines_list") return { status: "ok", engines: engines as never };
    if (command.operation === "local_engine_probe") {
      return {
        status: "ok",
        probe: {
          state: "ready", kind: "qwengine", endpoint: "http://127.0.0.1:8000", baseUrl: "http://127.0.0.1:8000/v1",
          models: ["Qwen4-35B-A3B-NVFP4"], contextTokens: 262144, supportsVision: true, meetsHermes64k: true,
        },
      };
    }
    if (command.operation === "local_engine_register") {
      engines = [{
        id: "qwengine", name: command.name, kind: "qwengine", endpoint: "http://127.0.0.1:8000",
        baseUrl: "http://127.0.0.1:8000/v1", state: "ready", models: ["Qwen4-35B-A3B-NVFP4"],
        hasApiKey: false, contextTokens: 262144, supportsVision: true, meetsHermes64k: true,
      }];
      return { status: "ok", engine: engines[0] as never, engines: engines as never };
    }
    if (command.operation === "local_engine_test") {
      return { status: "ok", engineId: command.engineId, model: command.model, toolCalling: true, streaming: true };
    }
    if (command.operation === "local_engine_remove") {
      engines = [];
      return { status: "ok", engines: [] };
    }
    if (command.operation === "strata_status") {
      return { status: "ok", strata: { state: "not-installed", installUrl: "https://github.com/Niko1221/Strata#install" } };
    }
    return hermesStatus({});
  });
  const onChanged = vi.fn();
  const user = userEvent.setup();
  render(<ProviderPages><LocalEngineCards client={client(manage)} runtime={null} onSnapshot={() => undefined} onChanged={onChanged} /></ProviderPages>);
  await user.click(await screen.findByRole("button", { name: /^Add your own/ }));
  await user.click(screen.getByRole("button", { name: "Check" }));
  expect(await screen.findByText(/Detected 1 model · 256K context · vision/)).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Connect" }));
  expect(await screen.findByText(/Connected qwengine to Hermes/)).toBeTruthy();
  expect(onChanged).toHaveBeenCalled();
  const card = await screen.findByRole("group", { name: "qwengine settings" });
  expect(within(card).getByText("Running")).toBeTruthy();
  await user.click(within(card).getAllByRole("button", { name: "Remove" })[0]!);
  expect(manage).toHaveBeenCalledWith({ operation: "local_engine_remove", engineId: "qwengine" });
});

it("shows the window Hermes granted a loaded model and whether weights spilled to system RAM", async () => {
  const manage = vi.fn(async (command: HermesModelsCommand): Promise<HermesModelsResult> => command.operation === "local_runtime_status"
    ? { ...hermesStatus({ downloadedModelId: modelId }),
      models: [{ modelId, sizeBytes: 17 * GB, loaded: true, placement: { grantedContextTokens: 131072, spilled: true } }] }
    : { status: "ok" });
  render(<ProviderPages><LocalEngineCards client={client(manage)} runtime={null} onSnapshot={() => undefined} /></ProviderPages>);
  const row = await openLlamacpp();
  expect(within(row).getByText(/loaded at 128K context · some weights in system RAM/)).toBeTruthy();
});

it("lists Avatar llama.cpp's tuned builds on this computer and loads or removes them on the engine", async () => {
  const served = "Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS";
  const other = "gemma-4-12b-it-qat-q4_0";
  const status = {
    status: "ok", engineId: "avatar-llama", build: "b12969", installed: true,
    server: { state: "ready", endpoint: "http://127.0.0.1:18480/v1", model: served, contextTokens: 262144 },
    models: [{ file: `${served}-00001-of-00002.gguf`, model: served, bytes: 37 * GB }, { file: `${other}.gguf`, model: other, bytes: 7 * GB }],
  };
  const calls: Array<Record<string, unknown>> = [];
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command !== "assistant_desktop_fast_llama") return null;
    calls.push(args as Record<string, unknown>);
    return status;
  });
  (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {};
  try {
    const user = userEvent.setup();
    const local = { deviceId: "pc", local: true, online: true, manageModels: async () => ({ status: "ok" }) } as unknown as DeviceRuntimeClient;
    const runtime = {
      version: 1, deviceId: "pc", updatedAt: new Date().toISOString(), installations: [], engines: [],
      hardware: { ramBytes: 64 * 1024 ** 3, vramBytes: 24 * 1024 ** 3, gpu: "RTX 4090", memoryKind: "dedicated" },
    } as never;
    render(<ProviderPages><LocalEngineCards client={local} runtime={runtime} onSnapshot={() => undefined} /></ProviderPages>);
    const advanced = await openProvider("Avatar llama.cpp");
    const card = screen.getByRole("group", { name: "Avatar llama.cpp settings" });
    expect(within(card).getByText("Running")).toBeTruthy();
    expect(within(card).getByText("Default")).toBeTruthy();
    expect(within(card).getByRole("group", { name: "Avatar llama.cpp launch settings" })).toBeTruthy();
    expect((await within(card).findByRole("note", { name: "Recommended default" })).textContent)
      .toContain("UD-IQ4_XS · 128K · q8_0 KV · MTP draft 2 (Auto) · engram on CPU");
    const qwen = within(advanced).getByRole("listitem", { name: "Qwen4 35B-A3B" });
    expect(within(qwen).getByText(/loaded at 256K context/)).toBeTruthy();
    const gemma = within(advanced).getByRole("listitem", { name: "Gemma 4 12B" });
    await user.click(within(gemma).getByRole("button", { name: "Load Gemma 4 12B" }));
    const serveCall = calls.find(call => call.operation === "serve") as { request: Record<string, unknown> };
    expect(serveCall.request).toMatchObject({ file: `${other}.gguf`, fitWindow: true, window: 131072, kv: "q8_0" });
    expect(serveCall.request.spec).toBeUndefined();
    await user.click(within(gemma).getByRole("button", { name: "Remove Gemma 4 12B" }));
    expect(calls).toContainEqual({ operation: "remove", model: other });
    expect(within(within(advanced).getByRole("listitem", { name: "Qwen3.6 35B-A3B" })).getByText("Available")).toBeTruthy();
  } finally {
    delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
    vi.mocked(invoke).mockImplementation(async () => null);
  }
});

it("makes Strata the default on a supported PC, prepares and serves its build, and falls back when it cannot load", async () => {
  const model = "Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS";
  const calls: Array<[string, Record<string, unknown>]> = [];
  let serveError: string | undefined;
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    const call = args as Record<string, unknown>;
    if (command === "assistant_desktop_strata") {
      calls.push(["strata", call]);
      if (call.operation === "serve" && serveError) throw serveError;
      return { status: "ok", engineId: "strata", version: "0.2.40", supported: true, installed: false, server: { state: "not-installed" }, models: [] };
    }
    if (command === "assistant_desktop_fast_llama") {
      calls.push(["llama", call]);
      return { status: "ok", engineId: "avatar-llama", build: "b12969", installed: true, server: { state: "stopped" }, models: [] };
    }
    return null;
  });
  (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {};
  try {
    const user = userEvent.setup();
    const manageModels = async (command: HermesModelsCommand) => command.operation === "strata_status"
      ? { status: "ok", strata: { state: "not-installed", installUrl: "https://github.com/Niko1221/Strata#install" } } : { status: "ok" };
    const local = { deviceId: "pc", local: true, online: true, manageModels } as unknown as DeviceRuntimeClient;
    const runtime = {
      version: 1, deviceId: "pc", updatedAt: new Date().toISOString(), installations: [], engines: [],
      hardware: { ramBytes: 64 * 1024 ** 3, vramBytes: 24 * 1024 ** 3, gpu: "RTX 4090", memoryKind: "dedicated" },
    } as never;
    const plans: string[] = [];
    render(<ProviderPages><LocalEngineCards client={local} runtime={runtime} onSnapshot={() => undefined}
      onAutoSetup={plan => { plans.push(plan.steps[0]!.engine); }} /></ProviderPages>);
    expect(await screen.findByRole("button", { name: /^Strata.*Default$/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Avatar llama\.cpp.*Default$/ })).toBeNull();
    const card = await openProvider("Strata");
    expect(within(within(card).getByRole("listitem", { name: "Qwen4 35B-A3B" })).getByRole("button", { name: "Download Qwen4 35B-A3B" })).toBeTruthy();
    // Avatar cannot fetch Strata's other models.
    expect(within(within(card).getByRole("listitem", { name: "Ling-3.2-Air" })).queryByRole("button", { name: /Download/ })).toBeNull();
    await backToProviders();

    await user.click(screen.getByRole("button", { name: "Set it up for me" }));
    await screen.findByText("All set");
    expect(plans).toEqual(["strata"]);
    const prepared = calls.filter(([engine, call]) => engine === "strata" && call.operation !== "status").map(([, call]) => call);
    expect(prepared.map(call => call.operation)).toEqual(["prepare", "serve"]);
    expect(prepared[1]!.request).toMatchObject({ model, family: "qwen4-35b-a3b", build: "GSQ-RCO-IQ3_XXS", window: 262144, parallel: 4 });
    // The backups download without loading, so they do not take the GPU from Strata.
    expect(calls.some(([engine, call]) => engine === "llama" && call.operation === "serve")).toBe(false);

    serveError = "Strata could not load the model.";
    await user.click(screen.getByRole("button", { name: "Set up again" }));
    await screen.findByText(/because Strata did not start \(Strata could not load the model\.\)/);
    expect(plans).toEqual(["strata", "avatar-llama"]);
    expect(calls.some(([engine, call]) => engine === "llama" && call.operation === "serve")).toBe(true);
  } finally {
    delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
    vi.mocked(invoke).mockImplementation(async () => null);
  }
});

it("saves the limits on the memory Strata takes", async () => {
  let limits = { keepFreeGib: null as number | null, maxChats: null as number | null };
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command !== "assistant_desktop_strata") return null;
    const call = args as { operation: string; limits?: typeof limits };
    if (call.operation === "limits") limits = call.limits!;
    return { status: "ok", engineId: "strata", version: "0.2.41", supported: true, installed: true, server: { state: "stopped" }, models: [], limits };
  });
  (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {};
  try {
    const user = userEvent.setup();
    const local = { deviceId: "pc", local: true, online: true, manageModels: async () => ({ status: "ok" }) } as unknown as DeviceRuntimeClient;
    const runtime = {
      version: 1, deviceId: "pc", updatedAt: new Date().toISOString(), installations: [], engines: [],
      hardware: { ramBytes: 64 * 1024 ** 3, vramBytes: 24 * 1024 ** 3, gpu: "RTX 4090", memoryKind: "dedicated" },
    } as never;
    render(<ProviderPages><LocalEngineCards client={local} runtime={runtime} onSnapshot={() => undefined} /></ProviderPages>);
    const card = await openProvider("Strata");
    await user.click(await within(card).findByRole("combobox", { name: "Memory to leave free" }));
    expect(screen.queryByRole("option", { name: "64 GB" })).toBeNull();
    await user.click(await screen.findByRole("option", { name: "25 GB" }));
    expect(await within(card).findByText(/at most 39 of 64 GB/)).toBeTruthy();
    await user.click(within(card).getByRole("combobox", { name: "Most chats at once" }));
    await user.click(await screen.findByRole("option", { name: "2" }));
    await waitFor(() => expect(limits).toEqual({ keepFreeGib: 25, maxChats: 2 }));
    await waitFor(() => expect((within(card).getByRole("combobox", { name: "Memory to leave free" }) as HTMLButtonElement).disabled).toBe(false));
    await user.click(within(card).getByRole("combobox", { name: "Memory to leave free" }));
    await user.click(await screen.findByRole("option", { name: "Automatic" }));
    await waitFor(() => expect(within(card).queryByText(/at most 39/)).toBeNull());
    expect(limits).toEqual({ keepFreeGib: null, maxChats: 2 });
  } finally {
    delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
    vi.mocked(invoke).mockImplementation(async () => null);
  }
});

it("persists Avatar llama.cpp launch overrides per hardware tier and keeps them across remounts", async () => {
  const status = {
    status: "ok", engineId: "avatar-llama", build: "b12969", installed: true,
    server: { state: "stopped" }, models: [],
  };
  vi.mocked(invoke).mockImplementation(async (command) => command === "assistant_desktop_fast_llama" ? status : null);
  (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {};
  window.localStorage.clear();
  try {
    const user = userEvent.setup();
    const local = { deviceId: "pc", local: true, online: true, manageModels: async () => ({ status: "ok" }) } as unknown as DeviceRuntimeClient;
    const runtime = {
      version: 1, deviceId: "pc", updatedAt: new Date().toISOString(), installations: [], engines: [],
      hardware: { ramBytes: 64 * 1024 ** 3, vramBytes: 24 * 1024 ** 3, gpu: "RTX 4090", memoryKind: "dedicated" },
    } as never;
    const view = render(<ProviderPages><LocalEngineCards client={local} runtime={runtime} onSnapshot={() => undefined} /></ProviderPages>);
    await openProvider("Avatar llama.cpp");
    const settings = await screen.findByRole("group", { name: "Avatar llama.cpp launch settings" });
    await user.click(within(settings).getByRole("combobox", { name: "Context window" }));
    await user.click(await screen.findByRole("option", { name: "64K" }));
    await user.click(within(settings).getByRole("combobox", { name: "Draft" }));
    await user.click(await screen.findByRole("option", { name: "Draft off" }));
    await user.click(within(settings).getByRole("button", { name: "Save for this hardware" }));
    expect(within(settings).getByText(/your saved choice/)).toBeTruthy();
    expect((await screen.findByRole("note", { name: "Recommended default" })).textContent)
      .toContain("64K");
    expect((await screen.findByRole("note", { name: "Recommended default" })).textContent)
      .not.toContain("MTP draft");
    view.unmount();
    render(<ProviderPages><LocalEngineCards client={local} runtime={runtime} onSnapshot={() => undefined} /></ProviderPages>);
    await openProvider("Avatar llama.cpp");
    expect(within(await screen.findByRole("group", { name: "Avatar llama.cpp launch settings" }))
      .getByText(/your saved choice/)).toBeTruthy();
    expect((await screen.findByRole("note", { name: "Recommended default" })).textContent).toContain("64K");
  } finally {
    delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
    window.localStorage.clear();
    vi.mocked(invoke).mockImplementation(async () => null);
  }
});

it("opens by saying what answers chats, and offers setup only when nothing does", async () => {
  const manage = async (command: HermesModelsCommand): Promise<HermesModelsResult> => command.operation === "local_runtime_status"
    ? hermesStatus({ downloadedModelId: modelId }) : { status: "ok" };
  const cards = (chats?: ChatsUse) => <ProviderPages><LocalEngineCards client={client(manage)} runtime={null} chats={chats} onSnapshot={() => undefined} /></ProviderPages>;
  const view = render(cards({ local: { engine: "llamacpp", model: modelId } }));
  expect(await screen.findByRole("heading", { name: "Your AI is ready" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Set it up for me" })).toBeNull();
  view.rerender(cards({ online: "Anthropic" }));
  expect(screen.getByText(/^Anthropic answers your chats/)).toBeTruthy();
  view.unmount();
  // A running engine with no model in it is not a working AI.
  render(<ProviderPages><LocalEngineCards client={client(async command => command.operation === "local_runtime_status" ? hermesStatus({}) : { status: "ok" })}
    runtime={null} chats={{ local: { engine: "llamacpp", model: modelId } }} onSnapshot={() => undefined} /></ProviderPages>);
  await screen.findByRole("button", { name: /^Hermes built-in.*Running/ });
  expect(screen.queryByRole("heading", { name: "Your AI is ready" })).toBeNull();
});
