// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import type { HarnessAdapter, HermesModelsResult } from "@assistant/adapters/browser";
import { DesktopSettingsPage } from "../src/components/DesktopSettingsPage.js";
import { ProviderPages } from "../src/settings/ProviderPages.js";
import { ProvidersSettings } from "../src/settings/ProvidersSettings.js";
import { SettingsDeviceSelector } from "../src/settings/SettingsDeviceSelector.js";
import { ThisComputerSettings } from "../src/settings/ThisComputerSettings.js";
import { createLocalDeviceRuntimeClient } from "../src/settings/deviceRuntimeClient.js";
import { createDeviceRuntimeHost } from "../src/settings/deviceRuntimeHost.js";
import { openProvider } from "./providerPagesHarness.js";
import type { NativeSetupStatus } from "../src/tauriBridge.js";

const native = vi.hoisted(() => ({
  invoke: vi.fn(),
  listeners: new Map<string, (event: { payload: NativeSetupStatus }) => void>(),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: native.invoke }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (event: string, listener: (event: { payload: NativeSetupStatus }) => void) => {
    native.listeners.set(event, listener);
    return () => native.listeners.delete(event);
  },
  emitTo: async () => undefined,
}));
const stops: Array<() => void> = [];
afterEach(() => { cleanup(); stops.splice(0).forEach(stop => stop()); native.invoke.mockReset(); native.listeners.clear(); vi.unstubAllGlobals(); });

const harness = (): HarnessAdapter => ({
  manageModels: vi.fn(async (): Promise<HermesModelsResult> => ({ status: "ok", capability: { version: 1, management: true, taskDispatch: true }, connections: [
    { id: "ollama", provider: "ollama", name: "Ollama", authentication: "local", configured: true, health: "configured", models: [] },
  ] })),
} as unknown as HarnessAdapter);

function localClient(owner = harness(), allowPreparation = true) {
  const host = createDeviceRuntimeHost({
    deviceId: "this-computer",
    readDeviceView: async () => ({
      engines: [], installedModels: [], hardware: { ramBytes: null, vramBytes: null, gpu: null }, voiceModel: "omnivoice",
    }),
    allowPreparation: () => allowPreparation,
    manageModels: owner.manageModels!,
    setVoiceModel: vi.fn(), replica: () => undefined, committed: async () => undefined,
    publish: async () => undefined,
  });
  stops.push(host.start());
  return createLocalDeviceRuntimeClient("this-computer", host);
}

const ollamaReady = (models: string[] = []) => ({
  provider: "ollama", installed: true, serverReachable: true, version: "0.40.21", status: "ready", systemMemoryGb: 64, models,
});
const renderProviders = (client = localClient()) => render(<ProviderPages><ProvidersSettings client={client} /></ProviderPages>);

it("offers a card for each local engine and leaves engines out of the computer page", async () => {
  renderProviders();
  const engines = await screen.findByRole("region", { name: "On this computer" });
  for (const name of [/^Strata/, /^Ollama/, /^Hermes built-in/, /^Add your own/]) expect(within(engines).getByRole("button", { name })).toBeTruthy();
  cleanup();
  render(<ThisComputerSettings client={localClient()} />);
  expect(await screen.findByText("Installations & background service")).toBeTruthy();
  expect(screen.queryByRole("button", { name: /^Ollama/ })).toBeNull();
});

it("groups Ollama models by publisher with context, size and status", async () => {
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  native.invoke.mockImplementation(async (command: string) => {
    if (command === "assistant_desktop_ollama_status") return ollamaReady(["qwen3.5:4b", "avatar-qwen3-5-4b:d8b0f5e9760c-64k"]);
    if (command === "assistant_desktop_ollama_models") {
      return [{ model: "qwen3.5:4b", installedBytes: 3_300_000_000, quantization: "Q4_K_M", nativeContextTokens: 262144 }];
    }
    if (command === "assistant_desktop_runtime_installations") return [];
    if (command === "assistant_desktop_ollama_residency") return false;
    return null;
  });
  renderProviders(localClient());
  await openProvider("Ollama");
  const official = await screen.findByRole("list", { name: "Ollama models from Ollama library" });
  const qwen = within(official).getByRole("listitem", { name: "Qwen3.5 4B" });
  expect(within(qwen).getByText("Installed")).toBeTruthy();
  // Dense KV: offered up to Hermes' 144K ladder target, not the trained 256K.
  expect(within(qwen).getByText("64K–144K")).toBeTruthy();
  expect(within(qwen).getByText("3.3 GB · needs 8 GB memory")).toBeTruthy();
  expect(within(qwen).getByRole("button", { name: "Remove Qwen3.5 4B" })).toBeTruthy();
  const inkling = within(screen.getByRole("list", { name: "Ollama models from ggml-org" })).getByRole("listitem", { name: "Inkling 2 Mini" });
  expect(within(inkling).getByText("Available")).toBeTruthy();
  expect(within(inkling).getByText("19 GB · needs 32 GB memory")).toBeTruthy();
  // Avatar's own copies never appear as models.
  expect(screen.queryByText(/avatar-/)).toBeNull();
});

it("disables model downloads when the build only uses existing runtimes", async () => {
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  native.invoke.mockImplementation(async (command: string) => command === "assistant_desktop_ollama_status" ? ollamaReady()
    : command === "assistant_desktop_runtime_installations" ? [] : command === "assistant_desktop_ollama_residency" ? false : null);
  renderProviders(localClient(harness(), false));
  await openProvider("Ollama");
  expect((await screen.findByRole("button", { name: "Download Inkling 2 Mini" }) as HTMLButtonElement).disabled).toBe(true);
});

it("offers live setup progress and recovery controls from Computer & runtimes", async () => {
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  const paused: NativeSetupStatus = {
    version: 1, stage: "checking", state: "error", model: null, automaticModel: true,
    message: "Readiness check paused", completedStages: [], findings: ["Hermes could not start."], verification: null,
  };
  native.invoke.mockImplementation(async (command: string) => {
    if (command === "assistant_desktop_setup_status") return paused;
    if (command === "assistant_desktop_ollama_residency") return false;
    if (command === "assistant_desktop_setup_export") return true;
    if (command === "assistant_desktop_setup_prepare") {
      const setup = { ...paused, state: "running" as const, stage: "components", message: "Installing components" };
      native.listeners.get("assistant://setup-progress")?.({ payload: setup });
      return setup;
    }
    return null;
  });
  const user = userEvent.setup();
  const openProviders = vi.fn();
  render(<DesktopSettingsPage onClose={() => undefined} permissions={null} models={null} runtimes={<ThisComputerSettings client={localClient()} onOpenProviders={openProviders} />}
    voice={null} updates={null} account={null} devices={null} initialSection="runtimes" />);
  const setup = within(screen.getByRole("region", { name: "Setup status and diagnostics" }));
  expect(await setup.findByText("Readiness check paused")).toBeTruthy();
  await user.click(setup.getByRole("button", { name: "Details" }));
  expect(setup.getByText("Hermes could not start.")).toBeTruthy();
  await user.click(setup.getByRole("button", { name: "Download diagnostics" }));
  expect(await setup.findByText("Diagnostics saved.")).toBeTruthy();
  await user.click(setup.getByRole("button", { name: "Local engine settings" }));
  expect(openProviders).toHaveBeenCalledOnce();
  await user.click(setup.getByRole("button", { name: "Retry setup" }));
  expect(await setup.findByText("Installing components")).toBeTruthy();
  act(() => native.listeners.get("assistant://setup-progress")!({
    payload: { ...paused, state: "ready", stage: "ready", message: "Assistant ready" },
  }));
  expect(await setup.findByText("Assistant ready")).toBeTruthy();
  expect(setup.queryByRole("button", { name: "Retry setup" })).toBeNull();
});

it("shows ready setup progress and Hermes doctor details for native doctor payloads and degrades gracefully on unknown doctor fields", async () => {
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  let nativeStatus: NativeSetupStatus = {
    version: 1, stage: "ready", state: "ready", model: "qwen3.5:4b", automaticModel: true,
    message: "Ready", completedStages: ["preparing", "components", "model", "checking", "ready"],
    findings: [], verification: null,
    doctor: {
      version: 1, checkedAt: 1_791_342_400, configurationMigrationIncomplete: false,
      profiles: [{
        profile: "default", status: "healthy", hermesVersion: "0.23.5", nativeExitCode: 0,
        checks: [{ index: 0, checkId: "config_file", label: "Config file", status: "completed", issues: 0, manualIssues: 0, warnings: 0, failures: 0 }],
      }],
    },
  };
  native.invoke.mockImplementation(async (command: string) => {
    if (command === "assistant_desktop_setup_status") return nativeStatus;
    if (command === "assistant_desktop_ollama_residency") return false;
    if (command === "assistant_desktop_runtime_installations") return [];
    return null;
  });
  const user = userEvent.setup();
  const first = render(<ThisComputerSettings client={localClient()} />);
  const region = within(screen.getByRole("region", { name: "Setup status and diagnostics" }));
  expect(await region.findByText("Ready")).toBeTruthy();
  expect(region.getByText("Verified assistant turn")).toBeTruthy();
  expect(region.getByText("4 of 4")).toBeTruthy();
  expect(region.queryByText("Setup diagnostics are unavailable.")).toBeNull();
  expect(region.queryByText("0 of 4")).toBeNull();
  await user.click(region.getByRole("button", { name: "Details" }));
  expect(region.getByText("Hermes default: healthy")).toBeTruthy();
  expect(region.getByText("0 issues · 0 warnings · 0 failed checks")).toBeTruthy();
  expect(region.queryByText("Native configuration migration is incomplete.")).toBeNull();
  first.unmount();

  nativeStatus = {
    ...nativeStatus,
    doctor: { version: 1, profiles: [], configurationMigrationIncomplete: true },
  };
  const second = render(<ThisComputerSettings client={localClient()} />);
  const migrationRegion = within(screen.getByRole("region", { name: "Setup status and diagnostics" }));
  expect(await migrationRegion.findByText("Ready")).toBeTruthy();
  expect(migrationRegion.getByText("4 of 4")).toBeTruthy();
  await user.click(migrationRegion.getByRole("button", { name: "Details" }));
  expect(migrationRegion.getByText("Native configuration migration is incomplete.")).toBeTruthy();
  second.unmount();

  nativeStatus = {
    ...nativeStatus,
    doctor: { version: 1, profiles: [], futureField: "unrecognized" } as NativeSetupStatus["doctor"],
  };
  render(<ThisComputerSettings client={localClient()} />);
  const fallbackRegion = within(screen.getByRole("region", { name: "Setup status and diagnostics" }));
  expect(await fallbackRegion.findByText("Ready")).toBeTruthy();
  expect(fallbackRegion.getByText("Verified assistant turn")).toBeTruthy();
  expect(fallbackRegion.getByText("4 of 4")).toBeTruthy();
  expect(fallbackRegion.queryByText("Setup diagnostics are unavailable.")).toBeNull();
  expect(fallbackRegion.queryByText("0 of 4")).toBeNull();
});

it("sets up Inkling from one Local runtimes action when neither its engine nor model is installed", async () => {
  Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {}, configurable: true });
  try {
    const model = "hf.co/ggml-org/Inkling-2-Mini-GGUF:IQ4_NL";
    let installed = false, served = false, downloaded = false;
    native.invoke.mockImplementation(async (command: string) => {
      switch (command) {
        case "assistant_desktop_ollama_status":
          return { provider: "ollama", installed, serverReachable: served, version: served ? "0.40.19" : null,
            status: downloaded ? "ready" : installed ? "available" : "missing", systemMemoryGb: 64,
            models: downloaded ? [model] : [] };
        case "assistant_desktop_ollama_install": installed = true; return;
        case "assistant_desktop_ollama_start": served = installed; return;
        case "assistant_desktop_ollama_pull": downloaded = served; return;
        case "assistant_desktop_ollama_load_model": return;
        case "assistant_desktop_ollama_delete_model": {
          const removed = downloaded ? [model] : [];
          downloaded = false;
          return {
            removed,
            status: { provider: "ollama", installed, serverReachable: served, version: served ? "0.40.19" : null,
              status: "available", systemMemoryGb: 64, models: [] },
          };
        }
        case "assistant_desktop_runtime_installations": return [];
        case "assistant_desktop_ollama_residency": return false;
        default: return null;
      }
    });
    const owner = harness();
    const user = userEvent.setup();
    const client = localClient(owner);
    render(<><ThisComputerSettings client={client} /><ProviderPages><ProvidersSettings client={client} /></ProviderPages></>);
    expect(await screen.findByText("No local model server is running yet.")).toBeTruthy();
    await openProvider("Ollama");
    const row = () => within(screen.getByRole("group", { name: "Ollama advanced settings" })).getByRole("listitem", { name: "Inkling 2 Mini" });
    expect(within(await within(screen.getByRole("group", { name: "Ollama advanced settings" })).findByRole("listitem", { name: "Inkling 2 Mini" })).getByText("19 GB · needs 32 GB memory")).toBeTruthy();
    await user.click(within(row()).getByRole("button", { name: "Download Inkling 2 Mini" }));
    expect(await within(row()).findByText("Installed")).toBeTruthy();
    expect(within(row()).getByRole("button", { name: "Remove Inkling 2 Mini" })).toBeTruthy();
    expect(await screen.findByText(/Ollama 0\.40\.19.*1 models available/)).toBeTruthy();
    expect(native.invoke).toHaveBeenCalledWith("assistant_desktop_ollama_pull", { model });
    expect(native.invoke).toHaveBeenCalledWith("assistant_desktop_ollama_load_model", { model, verify: true });

    await user.click(within(row()).getByRole("button", { name: "Remove Inkling 2 Mini" }));
    expect(native.invoke).toHaveBeenCalledWith("assistant_desktop_ollama_delete_model", { model });
    expect(await within(row()).findByRole("button", { name: "Download Inkling 2 Mini" })).toBeTruthy();
    expect(within(row()).getByText("Available")).toBeTruthy();
    expect(within(row()).queryByRole("button", { name: "Remove Inkling 2 Mini" })).toBeNull();
    expect(await screen.findByText(/Ollama 0\.40\.19.*0 models available/)).toBeTruthy();

  } finally {
    Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
  }
});

it("shows an installed model tag with Remove, and Download again once removed", async () => {
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  let models = ["qwen4:35b-a3b"];
  native.invoke.mockImplementation(async (command: string) => {
    if (command === "assistant_desktop_ollama_status") {
      return { provider: "ollama", installed: true, serverReachable: true, version: "0.40.21", status: "ready", systemMemoryGb: 64, models };
    }
    if (command === "assistant_desktop_ollama_delete_model") {
      models = [];
      return {
        removed: ["qwen4:35b-a3b"],
        status: { provider: "ollama", installed: true, serverReachable: true, version: "0.40.21", status: "available", systemMemoryGb: 64, models },
      };
    }
    if (command === "assistant_desktop_runtime_installations") return [];
    if (command === "assistant_desktop_ollama_residency") return false;
    return null;
  });
  const user = userEvent.setup();
  renderProviders(localClient());
  await openProvider("Ollama");
  const row = () => within(screen.getByRole("group", { name: "Ollama advanced settings" })).getByRole("listitem", { name: "Qwen4 35B-A3B" });
  expect(await within(screen.getByRole("group", { name: "Ollama advanced settings" })).findByRole("button", { name: "Remove Qwen4 35B-A3B" })).toBeTruthy();
  expect(within(row()).getByText("Installed")).toBeTruthy();
  expect(within(row()).queryByRole("button", { name: "Download Qwen4 35B-A3B" })).toBeNull();

  await user.click(within(row()).getByRole("button", { name: "Remove Qwen4 35B-A3B" }));
  expect(native.invoke).toHaveBeenCalledWith("assistant_desktop_ollama_delete_model", { model: "qwen4:35b-a3b" });
  expect(await within(row()).findByText("37 GB · needs 32 GB memory")).toBeTruthy();
  expect(within(row()).queryByRole("button", { name: "Remove Qwen4 35B-A3B" })).toBeNull();
  expect(within(row()).getByRole("button", { name: "Download Qwen4 35B-A3B" })).toBeTruthy();
});

it("scopes the device selector to the runtime page", async () => {
  const user = userEvent.setup();
  const changeDevice = vi.fn();
  render(<DesktopSettingsPage onClose={() => undefined} permissions={null} models={<p>Shared profiles</p>}
    runtimes={<SettingsDeviceSelector devices={[{ id: "here", name: "This computer", local: true, online: true },
      { id: "studio", name: "Studio", online: true }]} value="here" onChange={changeDevice} />}
    voice={<p>Voice</p>} updates={<p>Updates</p>} account={<p>Accounts</p>} devices={<p>Devices</p>} initialSection="installations" />);
  const navigation = within(screen.getByRole("navigation", { name: "Settings sections" }));
  expect(within(screen.getByRole("complementary")).queryByRole("combobox")).toBeNull();
  await user.click(screen.getByRole("combobox", { name: "Device" }));
  await user.click(await screen.findByRole("option", { name: /Studio/ }));
  expect(changeDevice).toHaveBeenCalledWith("studio");
  for (const section of [/^Appearance/, /^Profiles & models/, /^Voice/, /^Devices/, /^Accounts/, /^Updates/]) {
    await user.click(navigation.getByRole("button", { name: section }));
    expect(screen.queryByRole("combobox", { name: "Device" })).toBeNull();
  }
});

it("opens Permissions from an approval and shows the approval choices, project folder and chat apps", async () => {
  const user = userEvent.setup();
  render(<DesktopSettingsPage onClose={() => undefined} models={null} runtimes={null} voice={null} updates={null} account={null} devices={null}
    permissions={<><p>Approval choices</p><p>Project folder</p></>} communications={<p>Discord setup</p>} initialSection="approvals" />);
  expect(screen.getByText("Approval choices")).toBeTruthy();
  expect(screen.getByText("Project folder")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: /^Communications/ }));
  expect(screen.getByText("Discord setup")).toBeTruthy();
});

it("exposes Developer API in the settings shell when provided", () => {
  render(<DesktopSettingsPage onClose={() => undefined} permissions={null} models={null} runtimes={null} voice={null}
    updates={null} account={null} devices={null} developerApi={<p>API surface</p>} initialSection="developerApi" />);
  expect(screen.getByRole("button", { name: /^Developer API/ })).toBeTruthy();
  expect(screen.getByText("API surface")).toBeTruthy();
});

it("persists the per-computer Keep the model ready toggle for local Ollama and hides it for external servers", async () => {
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  let keepReady = false;
  let provider: "ollama" | "external" = "ollama";
  native.invoke.mockImplementation(async (command: string, args?: { enabled?: boolean }) => {
    if (command === "assistant_desktop_ollama_status") {
      return { provider, installed: true, serverReachable: true, version: "0.40.21", status: "ready", models: [] };
    }
    if (command === "assistant_desktop_ollama_residency") {
      if (typeof args?.enabled === "boolean") keepReady = args.enabled;
      return keepReady;
    }
    if (command === "assistant_desktop_runtime_installations") return [];
    return null;
  });
  const user = userEvent.setup();
  const { unmount } = renderProviders(localClient());
  await openProvider("Ollama");
  const toggle = await screen.findByRole("switch", { name: "Keep the model ready" });
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  await user.click(toggle);
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  expect(native.invoke).toHaveBeenCalledWith("assistant_desktop_ollama_residency", { enabled: true });
  await user.click(toggle);
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  expect(native.invoke).toHaveBeenCalledWith("assistant_desktop_ollama_residency", { enabled: false });
  unmount();

  provider = "external";
  renderProviders(localClient());
  await openProvider("Ollama");
  expect(await screen.findByText(/external model server/i)).toBeTruthy();
  expect(screen.queryByRole("switch", { name: "Keep the model ready" })).toBeNull();
});
