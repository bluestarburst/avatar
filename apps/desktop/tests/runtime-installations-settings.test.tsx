// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ThisComputerSettings } from "../src/settings/ThisComputerSettings.js";
import { createLocalDeviceRuntimeClient } from "../src/settings/deviceRuntimeClient.js";
import { createDeviceRuntimeHost } from "../src/settings/deviceRuntimeHost.js";
import * as bridge from "../src/tauriBridge.js";

const native = vi.hoisted(() => ({
  status: vi.fn(), control: vi.fn(), installations: vi.fn(), updateHermes: vi.fn(), updateOllama: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: async () => false }));
vi.mock("../src/tauriBridge.js", async importOriginal => ({
  ...await importOriginal<typeof bridge>(),
  isTauriEnvironment: () => true,
  getOllamaStatus: async () => null,
  getAssistantSetupStatus: async () => null,
  subscribeOllamaProgress: async () => () => undefined,
  subscribeComponentDownload: async () => () => undefined,
  subscribeAssistantSetup: async () => () => undefined,
  getRuntimeInstallations: native.installations,
  getBackgroundServiceStatus: native.status,
  setBackgroundServiceEnabled: native.control,
  autoUpdateHermes: native.updateHermes,
  updateManagedOllama: native.updateOllama,
}));
let stop: (() => void) | undefined;
function renderSettings() {
  const host = createDeviceRuntimeHost({
    deviceId: "desktop", allowPreparation: () => true,
    readDeviceView: async () => ({
      engines: [], installedModels: [], hardware: { ramBytes: null, vramBytes: null, gpu: null }, voiceModel: "pocket",
    }),
    setVoiceModel: vi.fn(), manageModels: async () => ({ status: "ok" }), replica: () => undefined,
    committed: async () => undefined, publish: async () => undefined,
  });
  stop = host.start();
  render(<ThisComputerSettings client={createLocalDeviceRuntimeClient("desktop", host)} />);
}

beforeEach(() => {
  native.installations.mockResolvedValue([]);
  native.status.mockResolvedValue({ supported: true, enabled: true, running: true, ready: true });
});
afterEach(() => { cleanup(); stop?.(); vi.resetAllMocks(); });

it("shows the native background setting without starting a service on mount", async () => {
  native.status.mockResolvedValue({ supported: true, enabled: false, running: false, ready: false });
  renderSettings();
  const toggle = await screen.findByRole("switch", { name: "Keep running in the background" });
  expect((toggle as HTMLInputElement).checked).toBe(false);
  expect(screen.getByText("Background service is stopped.")).toBeTruthy();
  expect(native.control).not.toHaveBeenCalled();
});

it.each(["error", "native string"])("keeps controls pending and reconciles a failed stop with a %s response", async kind => {
  let reject!: (error: Error | string) => void;
  native.control.mockReturnValue(new Promise((_, fail) => { reject = fail; }));
  renderSettings();
  const toggle = await screen.findByRole("switch", { name: "Keep running in the background" });
  const user = userEvent.setup();
  await user.click(toggle);
  expect((toggle as HTMLInputElement).disabled).toBe(true);
  expect((toggle as HTMLInputElement).checked).toBe(true);
  expect(screen.getByText("Updating runtime settings…")).toBeTruthy();
  native.status.mockResolvedValue({ supported: true, enabled: false, running: true, ready: false });
  reject(kind === "error" ? new Error("The owned service is still stopping.") : "The owned service is still stopping.");
  await screen.findByText("The owned service is still stopping.");
  await waitFor(() => expect((toggle as HTMLInputElement).disabled).toBe(false));
  expect((toggle as HTMLInputElement).checked).toBe(false);
  expect(screen.getByText("Background service is still running. Retry Stop before closing Avatar.")).toBeTruthy();
});

it("shows that a managed update was deferred and leaves an existing runtime alone", async () => {
  native.installations.mockResolvedValue([
    { runtime: "hermes", selected: { ownership: "managed" }, candidates: [], dataHome: "/hermes" },
    { runtime: "ollama", selected: { ownership: "existing", executable: "/bin/ollama" }, candidates: [], dataHome: "/ollama" },
  ]);
  native.updateHermes.mockResolvedValue({
    deferred: true, currentVersion: "0.21.6", latestVersion: "0.23.5",
    message: "Your current runtime stays active.",
  });
  renderSettings();
  await userEvent.setup().click(await screen.findByRole("button", { name: "Update all" }));
  expect(await screen.findByText("Your current runtime stays active. (installed 0.21.6, stable 0.23.5)")).toBeTruthy();
  expect(native.updateOllama).not.toHaveBeenCalled();
});
