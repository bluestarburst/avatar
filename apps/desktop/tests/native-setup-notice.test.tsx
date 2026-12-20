// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { NativeOllamaProgress, NativeSetupStatus } from "../src/tauriBridge.js";

const native = vi.hoisted(() => ({
  model: undefined as ((progress: NativeOllamaProgress) => void) | undefined,
  setup: undefined as ((status: NativeSetupStatus) => void) | undefined,
  read: vi.fn<() => Promise<NativeSetupStatus>>(),
  stop: vi.fn(), prepare: vi.fn(), management: vi.fn(),
  visibility: undefined as ((event: { payload: boolean }) => void) | undefined,
}));
vi.mock("../src/tauriBridge.js", () => ({
  TauriHermesHarnessAdapter: class { manageModels = native.management; },
  isTauriEnvironment: () => true,
  getAssistantSetupStatus: native.read,
  prepareAssistantSetup: native.prepare,
  subscribeAssistantSetup: async (listener: (status: NativeSetupStatus) => void) => { native.setup = listener; return native.stop; },
  subscribeComponentDownload: async () => native.stop,
  subscribeOllamaProgress: async (listener: (progress: NativeOllamaProgress) => void) => { native.model = listener; return native.stop; },
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (event: string, listener: (event: { payload: boolean }) => void) => {
    if (event === "assistant://setup-visibility") native.visibility = listener;
    return () => undefined;
  },
  emitTo: async () => undefined,
}));
import { NativeSetupNotice } from "../src/components/NativeSetupNotice.js";

const preparing: NativeSetupStatus = { version: 1, stage: "model", state: "running", model: "setup-model",
  automaticModel: true, message: "Preparing model", completedStages: ["components"], findings: [], verification: null };
beforeEach(() => { native.read.mockResolvedValue(preparing); });
afterEach(() => { cleanup(); native.model = undefined; native.setup = undefined; native.visibility = undefined; vi.resetAllMocks(); });

it.each(["running", "error"] as const)("keeps a dismissed %s setup hidden until an explicit reopen", async state => {
  native.read.mockResolvedValue({ ...preparing, state });
  render(<NativeSetupNotice />);
  fireEvent.click(await screen.findByRole("button", { name: "Hide setup" }));
  act(() => native.setup!({ ...preparing, state: "error", message: "Readiness check paused" }));
  expect(screen.queryByRole("region", { name: "Avatar setup" })).toBeNull();
  expect(native.prepare).not.toHaveBeenCalled();
  act(() => native.visibility!({ payload: false }));
  expect(await screen.findByRole("button", { name: "Retry setup" })).toBeTruthy();
});

it("preserves a newer progress event when an older startup snapshot arrives late", async () => {
  let finish!: (status: NativeSetupStatus) => void;
  native.read.mockReturnValue(new Promise(resolve => { finish = resolve; }));
  render(<NativeSetupNotice />);
  await waitFor(() => expect(native.read).toHaveBeenCalledOnce());
  act(() => native.setup!({ ...preparing, stage: "checking", message: "Checking readiness" }));
  await screen.findByText("Checking readiness");
  await act(async () => { finish(preparing); });
  expect(screen.queryByText("Preparing model")).toBeNull();
  expect(screen.getByText("Checking readiness")).toBeTruthy();
  expect(native.prepare).not.toHaveBeenCalled();
});

it("keeps completed setup hidden when an older retry response arrives late", async () => {
  native.read.mockResolvedValue({ ...preparing, state: "error", message: "Selected installation unavailable" });
  let finish!: (status: NativeSetupStatus) => void;
  native.prepare.mockReturnValue(new Promise(resolve => { finish = resolve; }));
  render(<NativeSetupNotice />);
  fireEvent.click(await screen.findByRole("button", { name: "Retry setup" }));
  await waitFor(() => expect(native.prepare).toHaveBeenCalledOnce());
  const checking: NativeSetupStatus = { ...preparing, stage: "checking", message: "Checking readiness" };
  act(() => native.setup!(checking));
  await screen.findByText("Checking readiness");
  act(() => native.setup!({ ...checking, stage: "ready", state: "ready", message: "Ready" }));
  expect(screen.queryByRole("progressbar")).toBeNull();
  await act(async () => { finish(checking); });
  expect(screen.queryByText("Checking readiness")).toBeNull();
  expect(screen.queryByRole("progressbar")).toBeNull();
});

it("observes native model download sizes before sign-in without starting an installation", async () => {
  const view = render(<NativeSetupNotice />);
  await screen.findByText("Preparing model");
  await waitFor(() => expect(native.model).toBeTypeOf("function"));
  act(() => native.model!({ model: "another-model", status: "pulling", completed: 64_000_000, total: 128_000_000 }));
  expect(screen.queryByText("Model download: 64 MB of 128 MB")).toBeNull();
  act(() => native.model!({ model: "setup-model", status: "pulling", completed: 64_000_000, total: 128_000_000 }));
  await screen.findByText("Model download: 64 MB of 128 MB");
  expect(native.prepare).not.toHaveBeenCalled();
  view.unmount();
  expect(native.stop).toHaveBeenCalledTimes(3);
});

it("offers existing model connections before sign-in after setup fails without retrying or enabling cloud automatically", async () => {
  native.read.mockResolvedValue({ ...preparing, state: "error", message: "No reliable local model fits." });
  native.management.mockResolvedValue({
    status: "ok",
    capability: { version: 1, management: true, taskDispatch: true },
    connections: [
      { id: "ollama", provider: "ollama", name: "Ollama", authentication: "local", configured: true, health: "configured", models: ["qwen3.5:0.8b"] },
      { id: "nous", provider: "nous", name: "Nous Portal", authentication: "oauth", configured: false, health: "disconnected", models: [] },
    ],
  });
  render(<NativeSetupNotice />);
  fireEvent.click(await screen.findByRole("button", { name: "AI model settings" }));
  await screen.findByRole("dialog", { name: "AI models" });
  await screen.findByRole("tablist", { name: "Model providers" });
  expect(await screen.findByRole("list", { name: "Ollama models" })).toBeTruthy();
  // Choosing another provider inside the modal must not dismiss it, sign in, or retry setup.
  fireEvent.click(screen.getByRole("tab", { name: "Nous Portal" }));
  expect(await screen.findByRole("button", { name: "Sign in with Nous Portal" })).toBeTruthy();
  expect(screen.getByRole("dialog", { name: "AI models" })).toBeTruthy();
  expect(native.management.mock.calls.map(([command]) => command.operation)).toEqual(["status"]);
  expect(native.prepare).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Close AI models" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(screen.getByRole("button", { name: "Retry setup" })).toBeTruthy();
});
