// @vitest-environment happy-dom
import { StrictMode, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { nativeTtsPlayback, renderHostMessageSpeech, type VoiceSetup } from "../src/nativeTts.js";

const native = vi.hoisted(() => ({
  invoke: vi.fn<(command: string, args?: Record<string, unknown>) => Promise<unknown>>(),
  progress: undefined as undefined | ((event: { payload: VoiceSetup }) => void),
  release: vi.fn(),
  listen: vi.fn<(name: string, callback: (event: { payload: VoiceSetup }) => void) => Promise<() => void>>(),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: native.invoke, isTauri: () => true }));
vi.mock("@tauri-apps/api/event", () => ({ listen: native.listen }));
import { LocalVoiceSettings } from "../src/components/LocalVoiceSettings.js";

beforeEach(() => {
  native.listen.mockImplementation(async (_name, callback) => { native.progress = callback; return native.release; });
});
afterEach(() => { cleanup(); native.invoke.mockReset(); native.listen.mockReset(); native.release.mockClear(); native.progress = undefined; });

describe("local voice settings", () => {
  it("retires a late subscription from a replaced effect without reading or adopting its setup state", async () => {
    let finish!: (release: () => void) => void;
    const retired = new Promise<() => void>(resolve => { finish = resolve; });
    const releaseRetired = vi.fn(), releaseActive = vi.fn();
    native.listen.mockReturnValueOnce(retired).mockResolvedValueOnce(releaseActive);
    native.invoke.mockResolvedValue({ installed: false, stage: "reference", state: "idle", message: "Current voice setup" });
    const view = render(<StrictMode><LocalVoiceSettings installationAllowed /></StrictMode>);
    await screen.findByText("Current voice setup");
    await act(async () => { finish(releaseRetired); });
    expect(releaseRetired).toHaveBeenCalledOnce();
    expect(native.invoke).toHaveBeenCalledTimes(1);
    view.unmount(); expect(releaseActive).toHaveBeenCalledOnce();
  });

  it("keeps acquisition explicit, carries the native selection, and shows pending progress without duplicate installation", async () => {
    let finish!: (setup: VoiceSetup) => void;
    const installation = new Promise<VoiceSetup>(resolve => { finish = resolve; });
    native.invoke.mockImplementation(async command => {
      if (command === "assistant_desktop_tts_setup_status") return { installed: false, stage: "reference", state: "idle", message: "Choose a reference." };
      if (command === "assistant_desktop_tts_choose_reference") return { selectionId: "native-choice", name: "my voice.mp3" };
      if (command === "assistant_desktop_tts_install") return installation;
      throw new Error("Unexpected command");
    });
    const user = userEvent.setup();
    const view = render(<LocalVoiceSettings installationAllowed />);
    await screen.findByText("Choose a reference.");
    expect(native.invoke.mock.calls.map(([command]) => command)).toEqual(["assistant_desktop_tts_setup_status"]);
    expect((screen.getByRole("button", { name: "Install local voice" }) as HTMLButtonElement).disabled).toBe(false);
    await user.click(screen.getByRole("button", { name: "Choose reference audio" }));
    await screen.findByText("my voice.mp3");
    await user.type(screen.getByRole("textbox", { name: "Reference transcript" }), "Hello, this is my voice.");
    await user.dblClick(screen.getByRole("button", { name: "Install local voice" }));
    expect(native.invoke.mock.calls.filter(([command]) => command === "assistant_desktop_tts_install")).toEqual([
      ["assistant_desktop_tts_install", { selectionId: "native-choice", transcript: "Hello, this is my voice.", model: "pocket" }],
    ]);
    await act(async () => { native.progress?.({ payload: { installed: false, stage: "model", state: "running", message: "Downloading voice model" } }); });
    expect(screen.getByRole("status").textContent).toBe("Downloading voice model");
    await act(async () => { finish({ installed: true, stage: "installed", state: "complete", message: "Voice installed." }); });
    expect(screen.getByRole("status").textContent).toBe("Voice installed.");
    expect((screen.getByRole("button", { name: "Update voice" }) as HTMLButtonElement).disabled).toBe(false);
    view.unmount(); expect(native.release).toHaveBeenCalledOnce();
  });

  it("retains the reference and transcript after a failed install and keeps existing-only sessions read-only", async () => {
    native.invoke.mockImplementation(async command => {
      if (command === "assistant_desktop_tts_setup_status") return { installed: false, stage: "reference", state: "idle", message: "Choose a reference." };
      if (command === "assistant_desktop_tts_choose_reference") return { selectionId: "retry-choice", name: "reference.wav" };
      native.progress?.({ payload: { installed: false, state: "error", stage: "error", message: "Offline. Retry voice setup." } });
      throw "Offline. Retry voice setup.";
    });
    const user = userEvent.setup();
    const view = render(<LocalVoiceSettings installationAllowed />);
    await user.click(screen.getByRole("button", { name: "Choose reference audio" }));
    await user.type(screen.getByRole("textbox", { name: "Reference transcript" }), "Keep this draft.");
    await user.click(screen.getByRole("button", { name: "Install local voice" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Offline");
    expect(screen.getAllByText("Offline. Retry voice setup.")).toHaveLength(1);
    expect(screen.queryByRole("status")).toBeNull();
    expect((screen.getByRole("textbox", { name: "Reference transcript" }) as HTMLTextAreaElement).value).toBe("Keep this draft.");
    view.rerender(<LocalVoiceSettings installationAllowed={false} />);
    expect((screen.getByRole("button", { name: "Choose reference audio" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Install local voice" }) as HTMLButtonElement).disabled).toBe(true);
    await waitFor(() => expect(native.invoke.mock.calls.filter(([command]) => command === "assistant_desktop_tts_install")).toHaveLength(1));
  });

  it("preserves an installed custom voice until reset, then installs the built-in Pocket voice once", async () => {
    const original = { installed: true, stage: "installed", state: "complete", message: "Custom voice ready.",
      defaultVoice: false, voiceName: "Custom voice", referenceText: "Keep my custom voice." };
    native.invoke.mockImplementation(async command => {
      if (command === "assistant_desktop_tts_setup_status") return original;
      if (command === "assistant_desktop_tts_install") return { ...original, defaultVoice: true, voiceName: "Built-in voice", message: "Voice restored." };
      throw new Error("Unexpected command");
    });
    const user = userEvent.setup();
    render(<LocalVoiceSettings installationAllowed />);
    await screen.findByText("Custom voice ready.");
    const reset = screen.getByRole("button", { name: "Use the built-in voice" });
    expect((screen.getByRole("textbox", { name: "Reference transcript" }) as HTMLTextAreaElement).value).toBe("Keep my custom voice.");
    expect(native.invoke.mock.calls.map(([command]) => command)).toEqual(["assistant_desktop_tts_setup_status"]);
    await user.click(reset);
    await screen.findByText("Built-in voice");
    const expectedTranscript = "";
    expect(native.invoke.mock.calls.filter(([command]) => command === "assistant_desktop_tts_install")).toEqual([
      ["assistant_desktop_tts_install", { selectionId: "builtin-voice-v1", transcript: expectedTranscript, model: "pocket" }],
    ]);
    expect(screen.queryByRole("textbox", { name: "Reference transcript" })).toBeNull();
  });

  it("selects Pocket without downloading, isolates its progress, and installs the selected engine", async () => {
    native.invoke.mockImplementation(async (command, args) => {
      if (command === "assistant_desktop_tts_setup_status") return { model: args?.model, installed: false, state: "idle", stage: "reference", message: args?.model === "pocket" ? "Pocket selected." : "Omni selected." };
      if (command === "assistant_desktop_tts_install") return { model: args?.model, installed: true, state: "complete", stage: "installed", message: "Pocket ready." };
      throw new Error("Unexpected command");
    });
    function Settings() {
      const [model, setModel] = useState<"omnivoice" | "pocket">("omnivoice");
      return <LocalVoiceSettings installationAllowed model={model} onVoiceSelected={setModel} />;
    }
    const user = userEvent.setup();
    render(<Settings />);
    await screen.findByText("Omni selected.");
    await user.click(screen.getByRole("combobox", { name: "Speech engine" }));
    await user.click(await screen.findByRole("option", { name: /Pocket TTS/ }));
    await screen.findByText("Pocket selected.");
    expect(native.invoke.mock.calls.filter(([command]) => command === "assistant_desktop_tts_install")).toHaveLength(0);
    await act(async () => { native.progress?.({ payload: { model: "omnivoice", installed: false, state: "running", stage: "model", message: "Wrong engine progress" } }); });
    expect(screen.queryByText("Wrong engine progress")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Install local voice" }));
    await screen.findByText("Pocket ready.");
    expect(native.invoke.mock.calls.filter(([command]) => command === "assistant_desktop_tts_install")).toEqual([
      ["assistant_desktop_tts_install", { model: "pocket", selectionId: "builtin-voice-v1", transcript: "" }],
    ]);
  });
});

describe("host speech playback calls", () => {
  afterEach(() => { native.invoke.mockReset(); native.listen.mockReset(); });

  it("sends the automatic flag and model with each playback, and stop reaches the host", async () => {
    native.listen.mockResolvedValue(() => undefined);
    native.invoke.mockResolvedValue(undefined);
    const playback = nativeTtsPlayback();
    await playback.play("Hello there.", 1, new AbortController().signal, () => undefined, true, "pocket");
    await playback.play("Read me.", 1, new AbortController().signal, () => undefined, false, "omnivoice");
    const plays = native.invoke.mock.calls.filter(([command]) => command === "assistant_desktop_tts_play").map(([, args]) => args);
    expect(plays).toMatchObject([
      { text: "Hello there.", automatic: true, model: "pocket" },
      { text: "Read me.", automatic: false, model: "omnivoice" },
    ]);
    await playback.stop();
    expect(native.invoke).toHaveBeenLastCalledWith("assistant_desktop_tts_stop");
  });

  it("cancels a host render as soon as its request is aborted, and a render that returns late is discarded", async () => {
    let finishRender!: (bytes: ArrayBuffer) => void;
    native.invoke.mockImplementation(command => command === "assistant_desktop_tts_render"
      ? new Promise<ArrayBuffer>(resolve => { finishRender = resolve; })
      : Promise.resolve(undefined));
    const controller = new AbortController();
    const rendering = renderHostMessageSpeech("request-1", "Stale reply.", 1, "omnivoice", controller.signal);
    controller.abort();
    expect(native.invoke).toHaveBeenCalledWith("assistant_desktop_tts_cancel_render", { requestId: "request-1" });
    finishRender(new ArrayBuffer(100));
    await expect(rendering).rejects.toMatchObject({ name: "AbortError" });
  });
});
