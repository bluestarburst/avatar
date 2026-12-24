// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { CompanionConfiguration, CompanionStatus, HarnessAdapter } from "@assistant/adapters/browser";
import { CompanionSettings } from "../src/components/CompanionSettings.js";

const native = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: native.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => undefined) }));

afterEach(() => { cleanup(); native.invoke.mockReset(); Reflect.deleteProperty(window, "__TAURI_INTERNALS__"); });

it("saves the configuration contract without capability metadata and seeds only a fresh relationship", async () => {
  let status: CompanionStatus = { version: 1, status: "ok", enabled: false,
    companionModel: "qwen3.5:4b", workerModel: "qwen3.5:9b", checkIns: { enabled: false },
    capability: { version: 1, profileMessaging: true, isolatedModels: true, localWorkerOnly: true } };
  const configure = vi.fn(async (configuration: CompanionConfiguration) => {
    status = { ...status, ...configuration };
    return status;
  });
  const harness = { companionStatus: async () => status, configureCompanion: configure } as unknown as HarnessAdapter;
  const user = userEvent.setup();
  const view = render(<CompanionSettings harness={harness} accountDisplayName="Morgan" />);
  const summary = await screen.findByRole("textbox", { name: /Confirmed relationship summary/ });
  await waitFor(() => expect((summary as HTMLTextAreaElement).value).toBe('Account display name: "Morgan".'));
  await user.click(screen.getByRole("checkbox", { name: "The companion manages requests with separate background task sessions" }));
  await user.click(screen.getByRole("button", { name: "Enable experimental companion" }));
  await screen.findByText("Enabled", { exact: true });
  expect(configure).toHaveBeenCalledWith({ version: 1, enabled: true, managerMode: true,
    companionModel: "qwen3.5:4b", workerModel: "qwen3.5:9b",
    relationshipSummary: 'Account display name: "Morgan".', checkIns: { enabled: false } });
  // An explicitly cleared summary is a user choice, including after Settings
  // is reopened. Account metadata must not repopulate it or overwrite memory.
  await user.clear(summary);
  await user.click(screen.getByRole("button", { name: "Save settings" }));
  await waitFor(() => expect(configure).toHaveBeenCalledTimes(2));
  expect(configure.mock.calls[1]![0].relationshipSummary).toBe("");
  view.unmount();
  render(<CompanionSettings harness={harness} accountDisplayName="Morgan" />);
  await waitFor(() => expect((screen.getByRole("textbox", { name: /Confirmed relationship summary/ }) as HTMLTextAreaElement).value).toBe(""));
});

it.each([
  { role: "Companion model", field: "companionModel", model: "gemma4:e4b", installed: false, fails: false },
  { role: "Worker model", field: "workerModel", model: "qwen3.5:4b", installed: true, fails: false },
  { role: "Companion model", field: "companionModel", model: "gemma4:e4b", installed: false, fails: true },
])("sets up $role through native Ollama before applying its isolated binding (failure=$fails)", async ({ role, field, model, installed, fails }) => {
  Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {}, configurable: true });
  const effects: string[] = [];
  let ready = installed;
  let present = installed, running = installed;
  let status: CompanionStatus = { version: 1, status: "ok", enabled: true,
    companionModel: "qwen3.5:4b", workerModel: "qwen3.5:0.8b", relationshipSummary: "Morgan", checkIns: { enabled: false },
    capability: { version: 1, profileMessaging: true, isolatedModels: true, localWorkerOnly: true } };
  const original = { ...status };
  native.invoke.mockImplementation(async (command: string, args?: { model?: string; selectedModel?: string }) => {
    if (command === "assistant_desktop_ollama_status") {
      expect(args?.selectedModel).toBe(model);
      return { installed: present, provider: "ollama", status: ready ? "ready" : "missing", serverReachable: running, models: ready ? [model] : [] };
    }
    if (command === "assistant_desktop_ollama_install") { effects.push("install"); present = true; return true; }
    if (command === "assistant_desktop_ollama_start") { effects.push("start"); running = true; return; }
    if (command === "assistant_desktop_ollama_pull") {
      expect(args?.model).toBe(model); effects.push("download");
      if (fails) throw new Error("Download interrupted");
      ready = true; return;
    }
    if (command === "assistant_desktop_ollama_load_model") { effects.push("load"); return; }
    throw new Error(`Unexpected command ${command}`);
  });
  const configure = vi.fn(async (value: CompanionConfiguration) => {
    expect(ready).toBe(true); effects.push("bind"); status = { ...status, ...value }; return status;
  });
  const harness = { companionStatus: async () => status, configureCompanion: configure } as unknown as HarnessAdapter;
  const user = userEvent.setup(); render(<CompanionSettings harness={harness} />);
  await waitFor(() => expect((screen.getByRole("combobox", { name: new RegExp(role) }) as HTMLButtonElement).disabled).toBe(false));
  await user.click(screen.getByRole("combobox", { name: new RegExp(role) }));
  await user.click(screen.getByRole("option", { name: new RegExp(model === "gemma4:e4b" ? "Gemma 4 E4B" : "Qwen3.5 4B") }));
  if (fails) {
    await screen.findByText("Download interrupted");
    expect(configure).not.toHaveBeenCalled(); expect(status).toEqual(original);
    expect(screen.getByRole("combobox", { name: new RegExp(role) }).textContent).toContain("4B");
  } else {
    await screen.findByText(`${role === "Companion model" ? "Companion" : "Worker"} now uses ${model}.`);
    expect(effects).toEqual(installed ? ["load", "bind"] : ["install", "start", "download", "load", "bind"]);
    expect(configure).toHaveBeenCalledWith({ version: 1, enabled: true, managerMode: false,
      companionModel: original.companionModel, workerModel: original.workerModel,
      relationshipSummary: "Morgan", checkIns: { enabled: false }, [field]: model });
  }
});
