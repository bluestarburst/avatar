// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MobileApp, MobileConversation } from "../src/MobileApp.js";
import { MobileLocalSpeechEngine } from "../src/localSpeechEngine.js";
import type { DeviceModelCatalog, HarnessModelStatus } from "@assistant/core/harness-fleet";
import * as callAudio from "../src/callAudio.js";
import { LocalTtsEngine } from "@assistant/core/browser";
import type { VoiceCallRequest } from "@assistant/core/conversation";
import type { ReplicatedTranscript } from "@assistant/core/conversation";
import { readCachedTranscript, writeCachedTranscript } from "../src/transcriptCache.js";

type TestWorkspace = ReturnType<typeof conversationWorkspaceFixture>;
type TestMeshView = {
  localDevice: ReturnType<typeof device>;
  connectedDevices: Array<ReturnType<typeof device>>;
  llmDevices: Array<ReturnType<typeof device>>;
  conversationHostCandidates?: Array<ReturnType<typeof device>>;
  selectedDeviceId?: string;
  messages: Array<{
    id: string;
    role: "user" | "assistant" | "system";
    text: string;
    ok?: boolean;
  }>;
  enrollmentStatus: "unenrolled" | "enrolling" | "enrolled" | "error";
  enrolledHostDeviceId?: string;
  connectionMessage?: string;
  approvals: [];
  workspaceStatus: "syncing" | "current" | "offline" | "error";
  workspace?: TestWorkspace;
  hostModelCatalog?: DeviceModelCatalog;
  harnessFleet: { harnesses: Record<string, ReturnType<typeof harnessDescriptor>>; jobs: Record<string, never>; migrations: Record<string, never>; runs: Record<string, never> };
};
type TestMesh = {
  replicatedHistory?: { transcript(id: string): Promise<ReplicatedTranscript | null>; subscribe(listener: () => void): () => void };
  emit(): void;
  enableWorkspace(workspace?: TestWorkspace): void;
  renameConversation(conversationId: string, title: string): Promise<{ queued: boolean }>;
  archiveConversation(conversationId: string): Promise<{ queued: boolean }>;
  restoreConversation(conversationId: string): Promise<{ queued: boolean }>;
  deleteConversation(conversationId: string): Promise<{ queued: boolean }>;
  selectedHostModel: string;
  profileReplica?: unknown;
  loadMessageSpeech(messageId: string, model: "omnivoice" | "pocket", speed: number, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer>>;
  hostModelStatus(): Promise<HarnessModelStatus>;
  hostModelCatalog(): Promise<DeviceModelCatalog>;
  hostCatalogByDevice: Record<string, DeviceModelCatalog>;
  ensureHostVoice(model: "omnivoice" | "pocket", install: boolean): Promise<{ installed: boolean; installing: boolean; state: string; stage: string; message: string; voiceName: string }>;
  calls: string[];
  startCalls: number;
  stopCalls: number;
  subscribeCalls: number;
  listeners: Set<() => void>;
  viewState: TestMeshView;
};

/** The voice sample the person imported on this phone; none ships with the app. */
const savedVoice = vi.hoisted(() => ({ reference: undefined as File | undefined }));
vi.mock("../src/clientTts.js", async importOriginal => ({
  ...await importOriginal<typeof import("../src/clientTts.js")>(),
  clientVoiceReference: async () => savedVoice.reference,
}));

const meshHarness = vi.hoisted(() => ({
  instances: [] as TestMesh[],
  nextStartPromise: null as Promise<void> | null,
  e2eEvents: [] as Array<{ kind: string; detail: Record<string, unknown> }>,
}));

vi.mock("../src/e2e.js", () => ({
  emitE2eEvent: vi.fn((kind: string, detail: Record<string, unknown> = {}) => {
    meshHarness.e2eEvents.push({ kind, detail });
  }),
  isE2eEnabled: () => false
}));

vi.mock("../src/browserMeshChat.js", () => {
  class FakeMobileBrowserMeshChat {
    replicatedHistory?: { transcript(id: string): Promise<ReplicatedTranscript | null>; subscribe(listener: () => void): () => void };
    readonly listeners = new Set<() => void>();
    readonly calls: string[] = [];
    readonly deviceId = "mobile";
    readonly runtime = "auto";
    startCalls = 0;
    stopCalls = 0;
    subscribeCalls = 0;
    selectedHostModel = "qwen3.5:0.8b";
    hostCatalogByDevice: Record<string, DeviceModelCatalog> = {};
    viewState: TestMeshView = {
      localDevice: device("mobile", "Mobile", []),
      connectedDevices: [device("desktop", "Desktop LLM", ["assistant.conversation.v1"])],
      llmDevices: [device("desktop", "Desktop LLM", ["assistant.conversation.v1"])],
      selectedDeviceId: "desktop",
      messages: [],
      enrollmentStatus: "enrolled",
      enrolledHostDeviceId: "desktop",
      approvals: [],
      workspaceStatus: "current",
      harnessFleet: {
        harnesses: Object.fromEntries([
          harnessDescriptor("desktop", "default", "Teto", { protected: true }),
          harnessDescriptor("desktop", "research", "Research"),
          harnessDescriptor("laptop", "notes", "Travel notes"),
        ].map(item => [item.harnessId, item])),
        jobs: {}, migrations: {}, runs: {},
      },
    };
    readonly subscribe = (listener: () => void): (() => void) => {
      this.subscribeCalls += 1;
      this.listeners.add(listener);
      return () => {
        this.listeners.delete(listener);
      };
    };
    readonly getSnapshot = () => this.viewState;

    constructor() {
      meshHarness.instances.push(this);
    }

    voiceCallPartialListener?: (callId: string, text: string) => void;
    setVoiceCallPartialListener(listener?: (callId: string, text: string) => void): void {
      this.voiceCallPartialListener = listener;
    }

    onChange(listener: () => void): () => void {
      this.listeners.add(listener);
      listener();
      return () => {
        this.listeners.delete(listener);
      };
    }

    async start(): Promise<void> {
      this.startCalls += 1;
      if (meshHarness.nextStartPromise) {
        return meshHarness.nextStartPromise;
      }
      return undefined;
    }

    async stop(): Promise<void> {
      this.stopCalls += 1;
      return undefined;
    }

    async updateAuth(): Promise<void> {}

    async loadMessageSpeech(messageId: string, model: "omnivoice" | "pocket", speed: number, signal: AbortSignal) {
      if (signal.aborted) throw new DOMException("Cancelled", "AbortError");
      this.calls.push(`speech:${messageId}:${model}:${speed}`);
      return new Uint8Array(44);
    }

    async streamCallSpeech(_messageId: string, model: "omnivoice" | "pocket", speed: number, signal: AbortSignal, _range: unknown,
      output: { append(pcm: Uint8Array): void; wav(bytes: Uint8Array): Promise<void>; complete(): void }) {
      if (signal.aborted) throw new DOMException("Cancelled", "AbortError");
      this.calls.push(`stream:${model}:${speed}`);
      const pcm = new Uint8Array(4);
      new DataView(pcm.buffer).setInt16(0, 2000, true);
      new DataView(pcm.buffer).setInt16(2, 2000, true);
      output.append(pcm);
      output.complete();
    }

    async ensureHostVoice(model: "omnivoice" | "pocket", install: boolean) {
      this.calls.push(`voice:${model}:${install}`);
      return { installed: false, installing: install, state: install ? "running" : "idle", stage: "model",
        message: install ? "Downloading voice model." : "", voiceName: "Kasane Teto" };
    }

    async refreshHarnessFleet(): Promise<void> {
      this.calls.push("fleet.list");
    }

    async hostModelStatus() {
      return {
        supported: true,
        provider: "ollama",
        selectedModel: this.selectedHostModel,
        availableModels: ["qwen3.5:0.8b", "qwen3.5:2b"],
      };
    }

    async hostModelCatalog(): Promise<DeviceModelCatalog> {
      const hostId = this.viewState.enrolledHostDeviceId ?? "desktop";
      this.calls.push(`catalog:${hostId}`);
      const catalog = this.hostCatalogByDevice[hostId] ?? {
        version: 1 as const,
        deviceId: hostId,
        connections: [],
      };
      this.viewState = { ...this.viewState, hostModelCatalog: catalog };
      this.emit();
      return catalog;
    }

    async configureHostModel(provider: string, model: string) {
      this.calls.push(`model:${provider}:${model}`);
      this.selectedHostModel = model;
      return this.hostModelStatus();
    }

    selectDevice(deviceId: string): void {
      this.calls.push(`select-device:${deviceId}`);
      this.viewState = {
        ...this.viewState,
        selectedDeviceId: deviceId,
        enrolledHostDeviceId: deviceId,
        hostModelCatalog: undefined,
      };
      this.emit();
    }

    enableWorkspace(workspace = conversationWorkspaceFixture()): void {
      this.viewState = {
        ...this.viewState,
        workspace,
        workspaceStatus: "current",
      };
      this.emit();
    }

    async openAssistantConversation(): Promise<boolean> {
      const assistant = this.viewState.workspace?.conversations.find(row => row.conversationMode === "assistant");
      if (!assistant) return false;
      await this.selectConversation(assistant.conversationId);
      return true;
    }

    async createConversation(): Promise<{ conversationId: string }> {
      const conversationId = "conversation-new";
      this.calls.push("create-conversation");
      this.viewState = {
        ...this.viewState,
        workspace: {
          ...this.viewState.workspace,
          activeConversationId: conversationId,
          drafts: {
            ...this.viewState.workspace.drafts,
            [conversationId]: "",
          },
        },
      };
      this.emit();
      return { conversationId };
    }

    startNewConversation(): void {
      this.calls.push("start-new-conversation");
      this.viewState = {
        ...this.viewState,
        workspace: {
          ...this.viewState.workspace,
          activeConversationId: undefined,
        },
      };
      this.emit();
    }

    async profileModelMissing(): Promise<boolean> {
      return false;
    }

    async selectConversation(conversationId: string): Promise<void> {
      this.calls.push(`select:${conversationId}`);
      this.viewState = {
        ...this.viewState,
        workspace: {
          ...this.viewState.workspace,
          activeConversationId: conversationId,
        },
      };
      this.emit();
    }

    setConversationDraft(conversationId: string, text: string): void {
      this.calls.push(`draft:${conversationId}:${text}`);
      this.viewState = {
        ...this.viewState,
        workspace: {
          ...this.viewState.workspace,
          drafts: {
            ...this.viewState.workspace.drafts,
            [conversationId]: text,
          },
        },
      };
      this.emit();
    }

    async renameConversation(conversationId: string, title: string): Promise<{ queued: boolean }> {
      this.calls.push(`rename:${conversationId}:${title}`);
      this.updateConversation(conversationId, { title, titleSource: "user" });
      return { queued: false };
    }

    async archiveConversation(conversationId: string): Promise<{ queued: boolean }> {
      this.calls.push(`archive:${conversationId}`);
      this.updateConversation(conversationId, {
        archivedAt: "2026-07-26T13:00:00.000Z",
      });
      return { queued: false };
    }

    async restoreConversation(conversationId: string): Promise<{ queued: boolean }> {
      this.calls.push(`restore:${conversationId}`);
      this.updateConversation(conversationId, { archivedAt: null });
      return { queued: false };
    }

    async deleteConversation(conversationId: string): Promise<{ queued: boolean }> {
      this.calls.push(`delete:${conversationId}`);
      const { [conversationId]: _deleted, ...projections } = this.viewState.workspace.projections;
      this.viewState = { ...this.viewState, workspace: {
        ...this.viewState.workspace,
        activeConversationId: undefined,
        conversations: this.viewState.workspace.conversations.filter((conversation) => conversation.conversationId !== conversationId),
        projections,
      } };
      this.emit();
      return { queued: false };
    }

    updateConversation(conversationId: string, changes: Record<string, unknown>): void {
      const nextConversation = {
        ...this.viewState.workspace.projections[conversationId].conversation,
        ...changes,
      };
      this.viewState = {
        ...this.viewState,
        workspace: {
          ...this.viewState.workspace,
          conversations: this.viewState.workspace.conversations.map((conversation) =>
            conversation.conversationId === conversationId
              ? nextConversation
              : conversation
          ),
          projections: {
            ...this.viewState.workspace.projections,
            [conversationId]: {
              ...this.viewState.workspace.projections[conversationId],
              conversation: nextConversation,
            },
          },
        },
      };
      this.emit();
    }

    async sendConversationPrompt(text: string, conversationId?: string): Promise<{ queued: boolean }> {
      if (!conversationId) conversationId = (await this.createConversation()).conversationId;
      this.calls.push(`prompt:${conversationId}:${text}`);
      if (conversationId) this.setConversationDraft(conversationId, "");
      return { queued: false };
    }

    async loadOlderConversationHistory(conversationId: string): Promise<void> {
      this.calls.push(`history:${conversationId}`);
    }

    async searchConversations(input: { query: string }) {
      this.calls.push(`search:${input.query}`);
      const conversation = this.viewState.workspace.projections["conversation-b"].conversation;
      return {
        hits: [{
          conversation,
          score: 1_000,
          matchKind: "transcript" as const,
          snippet: "A buried transcript result",
          matchedMessageId: "research-assistant",
        }],
        hasMore: false,
        nextCursor: null,
      };
    }

    view() {
      return this.viewState;
    }

    emit(): void {
      for (const listener of this.listeners) {
        listener();
      }
    }
  }

  return {
    MobileBrowserMeshChat: FakeMobileBrowserMeshChat,
    createMobileBrowserMeshChatFromEnv: () => new FakeMobileBrowserMeshChat()
  };
});

afterEach(() => {
  cleanup();
  meshHarness.instances.length = 0;
  meshHarness.nextStartPromise = null;
  meshHarness.e2eEvents.length = 0;
});

describe("MobileApp", () => {
  it("paints the Avatar thread stored on this device before the replica or host answers", async () => {
    const message = (messageId: string, text: string) => ({ kind: "message", key: `msg:${messageId}`, message: {
      messageId, nodeId: messageId, role: "assistant", authorDeviceId: "desktop", authorDeviceName: "Desktop",
      executorDeviceId: "desktop", executorDeviceName: "Desktop", runId: `run-${messageId}`, runState: "completed",
      status: "final", text, parts: [{ kind: "text", partId: "p0", text }], finishReason: "stop",
      createdAt: "2026-12-14T09:00:00.000Z", displayOrdinal: 1, admission: "sequenced" } });
    const transcript = (text: string) => ({ contract: "assistant.replicated-transcript/1", conversationId: "assistant-companion",
      accountWorkspaceId: "workspace", projectionDigest: "a".repeat(64), completeness: "complete", pendingParentCount: 0,
      items: [message("cached", text)] }) as unknown as ReplicatedTranscript;
    try {
      writeCachedTranscript("assistant-test-user", { conversationId: "assistant-companion",
        transcript: transcript("Last night's food tour plan"), viewingDeviceId: "mobile" });
      render(<MobileApp />);
      // First paint: no host, no replica, no placeholder or spinner.
      expect(screen.getByText("Last night's food tour plan")).toBeTruthy();
      expect(screen.queryByText("Send a message to start your conversation.")).toBeNull();
      expect(screen.queryByRole("status", { name: /Loading/ })).toBeNull();

      const mesh = meshHarness.instances.at(-1)!;
      mesh.replicatedHistory = { transcript: async () => transcript("Synced from the replica"), subscribe: () => () => {} };
      const base = conversationWorkspaceFixture();
      const planning = base.projections["conversation-a"]!;
      const avatar = { ...planning.conversation, conversationId: "assistant-companion" };
      act(() => mesh.enableWorkspace({ ...base, activeConversationId: avatar.conversationId, conversations: [avatar],
        projections: { [avatar.conversationId]: { ...planning, conversation: avatar, messages: [] } } }));
      expect(await screen.findByText("Synced from the replica")).toBeTruthy();
      expect(screen.queryByText("Last night's food tour plan")).toBeNull();
      await waitFor(() => expect(readCachedTranscript("assistant-test-user")?.transcript.items[0])
        .toMatchObject({ message: { text: "Synced from the replica" } }));
    } finally {
      localStorage.clear();
    }
  });

  it("briefly reports a dictation failure in the composer and allows early dismissal", async () => {
    const start = vi.spyOn(MobileLocalSpeechEngine.prototype, "start")
      .mockRejectedValue(new Error("Microphone permission denied"));
    vi.useFakeTimers();
    try {
      render(<MobileApp />);
      const composer = within(screen.getByRole("form", { name: "Message composer" }));
      const record = () => act(async () => {
        fireEvent.click(composer.getByRole("button", { name: "Start local speech recording" }));
      });
      expect(composer.queryByRole("alert")).toBeNull();
      await record();
      expect(composer.getByRole("alert").textContent).toBe("Microphone permission denied");
      act(() => vi.advanceTimersByTime(5000));
      expect(composer.queryByRole("alert")).toBeNull();
      await record();
      fireEvent.click(composer.getByRole("button", { name: "Dismiss voice error" }));
      expect(composer.queryByRole("alert")).toBeNull();
    } finally {
      cleanup();
      vi.useRealTimers();
      start.mockRestore();
    }
  });

  it("asks an overtaken prompt again through the conversation command path", async () => {
    const user = userEvent.setup();
    render(<MobileApp />);
    const mesh = meshHarness.instances.at(-1)!;
    const overtaken = { messageId: "old", nodeId: "old", role: "user" as const, authorDeviceId: "mobile", authorDeviceName: "Phone",
      executorDeviceId: "desktop", executorDeviceName: "Desktop", runId: "run-old", runState: "not_run_diverged" as const,
      status: "final" as const, text: "Plan the food tour", parts: [{ kind: "text", partId: "p0", text: "Plan the food tour" }],
      finishReason: null, createdAt: "2026-11-20T09:00:00.000Z", displayOrdinal: 1, admission: "offline" as const };
    let conversationId = "";
    mesh.replicatedHistory = {
      transcript: async id => {
        conversationId = id;
        return { contract: "assistant.replicated-transcript/1", conversationId: id, accountWorkspaceId: "workspace",
          projectionDigest: "a".repeat(64), completeness: "complete", pendingParentCount: 0,
          items: [{ kind: "message", key: "msg:old", message: overtaken }] } as unknown as ReplicatedTranscript;
      },
      subscribe: () => () => {},
    };
    act(() => mesh.enableWorkspace());
    expect(await screen.findByText("Not run")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Ask again" }));
    await waitFor(() => expect(mesh.calls).toContain(`prompt:${conversationId}:Plan the food tour`));
    expect(mesh.calls.filter(call => call.startsWith("prompt:"))).toHaveLength(1);
  });
  it("shows replicated archive state after catch-up and clears it after restore", async () => {
    render(<MobileApp />);
    const mesh = meshHarness.instances.at(-1)!;
    let archived = true;
    let notify = () => {};
    mesh.replicatedHistory = {
      transcript: async id => ({ contract: "assistant.replicated-transcript/1", conversationId: id,
        accountWorkspaceId: "workspace", projectionDigest: "a".repeat(64), completeness: "complete",
        pendingParentCount: 0, items: [], metadata: { title: "Synced title", archived } }),
      subscribe: listener => { notify = listener; return () => {}; },
    };
    act(() => mesh.enableWorkspace());
    expect(await screen.findByText("This conversation is archived")).toBeTruthy();
    expect(screen.getByText("Synced title")).toBeTruthy();
    archived = false;
    act(() => notify());
    await waitFor(() => expect(screen.queryByText("This conversation is archived")).toBeNull());
  });
  it("lets clients choose host speech and preserves their local voice choice", async () => {
    const user = userEvent.setup();
    const openVoiceSettings = async () => {
      await user.click(screen.getByRole("button", { name: "Avatar preferences" }));
      await user.click(await screen.findByRole("button", { name: /^Voice$/ }));
    };
    const choose = async (field: RegExp, option: RegExp) => {
      await user.click(await screen.findByRole("combobox", { name: field }));
      await user.click(await screen.findByRole("option", { name: option }));
    };
    const selection = async (field: RegExp) => (await screen.findByRole("combobox", { name: field })).textContent;
    try {
      const firstLaunch = render(<MobileApp />);
      await openVoiceSettings();
      await choose(/Speech model/, /KittenTTS Nano/);
      await choose(/Voice$/, /^Luna$/);
      await choose(/Speech comes from/, /^My computer$/);
      await choose(/^Voice/, /^Pocket TTS$/);
      expect(screen.queryByRole("combobox", { name: /Speech model/ })).toBeNull();

      firstLaunch.unmount();
      render(<MobileApp />);
      await openVoiceSettings();
      expect(await selection(/Speech comes from/)).toBe("My computer");
      expect(await selection(/^Voice/)).toBe("Pocket TTS");

      await choose(/Speech comes from/, /^This device$/);
      expect(await selection(/Speech model/)).toBe("KittenTTS Nano");
      expect(await selection(/Voice$/)).toBe("Luna");
    } finally {
      localStorage.clear();
    }
  });
  it("asks the host to download the voice chosen for host speech", async () => {
    const user = userEvent.setup();
    render(<MobileApp />);
    const mesh = meshHarness.instances.at(-1)!;
    await user.click(screen.getByRole("button", { name: "Avatar preferences" }));
    await user.click(await screen.findByRole("button", { name: /^Voice$/ }));
    await user.click(screen.getByRole("combobox", { name: /Speech comes from/ }));
    await user.click(await screen.findByRole("option", { name: "My computer" }));
    expect(await screen.findByText(/Your computer is downloading Pocket TTS: Downloading voice model\./)).toBeTruthy();
    expect(mesh.calls).toContain("voice:pocket:true");
    expect(mesh.calls).not.toContain("voice:omnivoice:true");
    await user.click(screen.getByRole("combobox", { name: /^Voice/ }));
    await user.click(await screen.findByRole("option", { name: "OmniVoice" }));
    expect(await screen.findByText(/Your computer is downloading OmniVoice/)).toBeTruthy();
    expect(mesh.calls).toContain("voice:omnivoice:true");
    localStorage.removeItem("assistant.tts.hostModel");
    localStorage.removeItem("assistant.tts.source");
  });
  describe("speech output", () => {
    afterEach(() => {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      localStorage.clear();
      savedVoice.reference = undefined;
    });

    function setup(model: string, automatic: boolean, host: boolean, importedReference = !host && model === "pocket") {
      localStorage.setItem("assistant.tts.source", host ? "host" : "device");
      localStorage.setItem(host ? "assistant.tts.hostModel" : "assistant.tts.clientModel", model);
      localStorage.setItem("assistant.tts.autoRead", String(automatic));
      localStorage.setItem("assistant.tts.speed", "1");
      const clips: Float32Array[] = [];
      const generated: Array<{ model: string; text: string }> = [];
      const pcm = Float32Array.from({ length: 24000 }, (_, i) => i % 2 ? -0.125 : 0.125);
      vi.stubGlobal("Worker", class extends EventTarget {
        terminate() {}
        postMessage(message: { type: string; model: string; text: string; requestId: string }) {
          if (message.type === "generate") generated.push({ model: message.model, text: message.text });
          const data = message.type === "prepare" ? { type: "ready" }
            : { type: "audio", requestId: message.requestId, audio: pcm.slice().buffer, sampleRate: 24000 };
          queueMicrotask(() => this.dispatchEvent(new MessageEvent("message", { data })));
        }
      });
      if (importedReference) savedVoice.reference = new File([pcm.slice().buffer], "my-voice.wav", { type: "audio/wav" });
      vi.stubGlobal("AudioContext", class {
        destination = {};
        state = "running";
        async close() {}
        async decodeAudioData(bytes: ArrayBuffer) {
          const samples = new Float32Array(bytes);
          return { duration: samples.length / 24000, sampleRate: 24000, numberOfChannels: 1, getChannelData: () => samples };
        }
        createBuffer(_channels: number, size: number) {
          const samples = new Float32Array(size);
          return { copyToChannel: (input: Float32Array) => samples.set(input), getChannelData: () => samples };
        }
        createBufferSource() {
          const destination = this.destination;
          return new class extends EventTarget {
            playbackRate = { value: 1 };
            buffer!: { getChannelData(): Float32Array };
            output?: object;
            connect(output: object) { this.output = output; }
            start() {
              if (this.output === destination) clips.push(this.buffer.getChannelData().slice());
              setTimeout(() => this.dispatchEvent(new Event("ended")), 0);
            }
            stop() { this.dispatchEvent(new Event("ended")); }
          }();
        }
      });
      const stop = vi.fn(async () => {});
      vi.spyOn(callAudio, "createCallAudio").mockReturnValue({
        start: async () => {}, stop, mute: async () => {}, speaker: async () => {},
      });
      render(<MobileApp />);
      const mesh = meshHarness.instances.at(-1)!;
      const controls: VoiceCallRequest[] = [];
      const prepare = vi.fn(async () => {});
      Object.assign(mesh, {
        async controlVoiceCall(request: VoiceCallRequest) {
          controls.push(request);
          return { active: request.action !== "stop", pending: false, status: "Listening…" };
        },
        prepareMessageSpeech: prepare,
      });
      vi.spyOn(mesh, "ensureHostVoice").mockImplementation(async voice => ({
        installed: voice === model, installing: false, state: "complete", stage: "installed", message: "", voiceName: voice,
      }));
      const load = vi.spyOn(mesh, "loadMessageSpeech").mockImplementation(async () => new Uint8Array(pcm.slice().buffer));
      const audible = new Uint8Array(480);
      const view = new DataView(audible.buffer);
      for (let index = 0; index < audible.byteLength; index += 2) view.setInt16(index, 2000, true);
      const stream = vi.spyOn(mesh, "streamCallSpeech").mockImplementation(async (_id, _model, _speed, signal, _range, output) => {
        if (signal.aborted) throw new DOMException("Cancelled", "AbortError");
        output.append(audible);
        output.complete();
      });
      const workspace = conversationWorkspaceFixture();
      workspace.drafts["conversation-a"] = "";
      workspace.projections["assistant-companion"] = { ...workspace.projections["conversation-a"]!, messages: [] };
      act(() => mesh.enableWorkspace(workspace));
      const reply = (id: string, text: string) => {
        const target = controls.at(-1)?.action === "stop" || !controls.length ? "conversation-a" : "assistant-companion";
        const projection = workspace.projections[target]!;
        projection.messages.push({ ...conversationMessage(id, target, "assistant", text, String(projection.messages.length + 1)),
          finalizedAt: new Date().toISOString() });
        act(() => mesh.enableWorkspace({ ...workspace, projections: { ...workspace.projections,
          [target]: { ...projection, messages: [...projection.messages] } } }));
      };
      return { clips, generated, controls, stop, load, stream, reply, prepare };
    }

    for (const route of ["host", "device"]) {
      const host = route === "host";
      it.each(host ? ["omnivoice", "pocket"] : ["kitten", "kokoro", "pocket"])(
        route + " %s plays manual and automatic replies without replaying history", async model => {
          const { clips, generated, load, reply } = setup(model, true, host);
          fireEvent.click(await screen.findByRole("button", { name: "Read message aloud" }));
          await waitFor(() => expect(clips).toHaveLength(1));
          reply("new", "First sentence. Second sentence.");
          await waitFor(() => expect(clips).toHaveLength(3));
          expect(clips.map(clip => [...clip.slice(0, 2)])).toEqual(Array(3).fill([0.125, -0.125]));
          if (host) {
            expect(load.mock.calls.map(([id, voice]) => [id, voice])).toEqual([
              ["planning-assistant", model], ["new", model], ["new", model],
            ]);
            expect(load.mock.calls.slice(1).map(args => Array.from(args).at(4))).toEqual([
              { start: 0, end: 15 }, { start: 15, end: 32 },
            ]);
            expect(generated).toHaveLength(0);
          } else {
            expect(generated).toEqual([model === "pocket" ? "Cached planning reply." : "Cached planning reply", "First sentence.", "Second sentence."].map(text => ({ model, text })));
            expect(load).not.toHaveBeenCalled();
          }
        });
    }

    it("previews the on-device Pocket reference without sending speech to the host", async () => {
      const { clips, generated, load } = setup("pocket", false, false);
      fireEvent.click(await screen.findByRole("button", { name: "Avatar preferences" }));
      fireEvent.click(await screen.findByRole("button", { name: /^Voice$/ }));
      fireEvent.click(await screen.findByRole("button", { name: "Preview" }));
      await waitFor(() => expect(clips).toHaveLength(1));
      expect(generated[0]).toMatchObject({ model: "pocket", text: expect.stringContaining("ready to read") });
      expect(load).not.toHaveBeenCalled();
    });

    it("asks for a voice reference instead of failing silently when Pocket has none on this phone", async () => {
      const { clips, generated } = setup("pocket", false, false, false);
      fireEvent.click(await screen.findByRole("button", { name: "Avatar preferences" }));
      fireEvent.click(await screen.findByRole("button", { name: /^Voice$/ }));
      fireEvent.click(await screen.findByRole("button", { name: "Preview" }));
      expect(await screen.findByText(/reference/i, { selector: "[role=alert], [role=status], [role=alert] *, [role=status] *" })).toBeTruthy();
      expect(generated).toHaveLength(0);
      expect(clips).toHaveLength(0);
    });

    it("hangs up during host generation and discards a late clip after redial", async () => {
      const { clips, controls, stream, reply } = setup("pocket", false, false);
      let finish!: () => void;
      stream.mockImplementationOnce((_id, _model, _speed, signal) => new Promise<void>((resolve, reject) => {
        finish = () => resolve();
        signal.addEventListener("abort", () => reject(new DOMException("Cancelled", "AbortError")), { once: true });
      }));
      fireEvent.click(await screen.findByRole("button", { name: "Start call" }));
      const hangup = await screen.findByRole("button", { name: "Hang up call" });
      reply("interrupted", "Do not play this.");
      await waitFor(() => expect(stream).toHaveBeenCalledOnce());
      const signal = stream.mock.calls[0]![3];
      fireEvent.click(hangup);
      await waitFor(() => expect(signal.aborted).toBe(true));
      fireEvent.click(await screen.findByRole("button", { name: "Start call" }));
      await screen.findByRole("button", { name: "Hang up call" });
      const second = controls.filter(r => r.action === "start")[1]!;
      await act(async () => { finish(); });
      expect(clips).toHaveLength(0);
      expect(controls.filter(r => r.callId === second.callId && r.action === "playback")).toHaveLength(0);
      reply("fresh", "Fresh reply.");
      await waitFor(() => expect(clips).toHaveLength(1));
      fireEvent.click(screen.getByRole("button", { name: "Hang up call" }));
    });

    it("stops the reply when the caller interrupts, tells the host what was heard and speaks the next answer", async () => {
      const { clips, controls, reply } = setup("pocket", false, false);
      let hear!: (pcm: string) => void;
      vi.spyOn(callAudio, "createCallAudio").mockReturnValue({
        start: async (_id, audio) => { hear = audio; }, stop: async () => {}, mute: async () => {}, speaker: async () => {},
      });
      const stop = vi.spyOn(LocalTtsEngine.prototype, "heardFraction").mockReturnValue(0.5);
      const mesh = meshHarness.instances.at(-1)!;
      Object.assign(mesh, { async controlVoiceCall(request: VoiceCallRequest) {
        controls.push(request);
        return { active: request.action !== "stop", pending: false, status: "Listening…", floor: request.action === "audio" ? "stop" : "play" };
      } });
      vi.spyOn(mesh, "streamCallSpeech").mockImplementation(async (id, _model, _speed, signal, _range, output) => {
        output.append(new Uint8Array(480).fill(7));
        if (id === "long") await new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new DOMException("Cancelled", "AbortError"))));
        output.complete();
      });
      fireEvent.click(await screen.findByRole("button", { name: "Start call" }));
      const hangup = await screen.findByRole("button", { name: "Hang up call" });
      reply("long", "One two three four. Never said.");
      const playback = () => controls.flatMap(request => request.action === "playback" ? [[request.enabled, request.text ?? request.heard]] : []);
      await waitFor(() => expect(playback()).toEqual([[true, "One two three four."]]));
      await act(async () => { hear("AAAA"); });
      await waitFor(() => expect(playback()).toEqual([[true, "One two three four."], [false, "One two"]]));
      expect(screen.getByRole("button", { name: "Hang up call" })).toBeTruthy();
      const before = clips.length;
      reply("answer", "The answer.");
      await waitFor(() => expect(clips.length).toBeGreaterThan(before));
      await waitFor(() => expect(playback().slice(2)).toEqual([[true, "The answer."], [false, undefined]]));
      stop.mockRestore();
      fireEvent.click(hangup);
    });

    it("keeps the Avatar call when the visible thread changes to a specialist", async () => {
      const { controls, stop } = setup("pocket", false, false);
      fireEvent.click(await screen.findByRole("button", { name: "Start call" }));
      const hangup = await screen.findByRole("button", { name: "Hang up call" });
      await waitFor(() => expect(controls[0]).toMatchObject({ action: "start", conversationId: "assistant-companion" }));
      const mesh = meshHarness.instances.at(-1)!;
      // Research is a specialist thread; the call's identity stays on Avatar's main thread.
      await act(async () => { await mesh.selectConversation("conversation-b"); });
      expect(screen.getByRole("button", { name: "Hang up call" })).toBeTruthy();
      expect(controls.filter(request => request.action === "stop")).toHaveLength(0);
      expect(stop).not.toHaveBeenCalled();
      expect(controls.every(request => request.conversationId === "assistant-companion")).toBe(true);
      fireEvent.click(hangup);
      await waitFor(() => expect(controls.at(-1)).toMatchObject({ action: "stop", conversationId: "assistant-companion" }));
    });

    it.each(["pocket", "omnivoice"])("uses host %s during calls, releases failed playback and speaks the next turn", async model => {
      localStorage.setItem("assistant.tts.hostModel", model);
      const { clips, controls, stop, load, stream, reply, prepare } = setup(model, false, false);
      fireEvent.click(await screen.findByRole("button", { name: "Start call" }));
      const hangup = await screen.findByRole("button", { name: "Hang up call" });
      await waitFor(() => expect(controls[0]).toMatchObject({ action: "start", model, conversationId: "assistant-companion" }));
      const speech = model === "pocket" ? stream : load;
      speech.mockRejectedValueOnce(new Error("Generation failed"));
      reply("failed", "First attempt.");
      const gates = () => controls.flatMap(request => request.action === "playback" ? [request.enabled] : []);
      await waitFor(() => expect(speech).toHaveBeenCalledOnce());
      expect(gates()).toEqual([]);
      expect(clips).toHaveLength(0);
      reply("retry", "Next turn.");
      await waitFor(() => expect(gates()).toEqual([true, false]));
      expect(clips).toHaveLength(1);
      expect(speech.mock.calls.at(-1)?.slice(0, 2)).toEqual(["retry", model]);
      expect(prepare).not.toHaveBeenCalled();
      fireEvent.click(hangup);
      await waitFor(() => expect(controls.at(-1)?.action).toBe("stop"));
      expect(stop).toHaveBeenCalledOnce();
      reply("after", "Stay silent.");
      if (model === "pocket") {
        expect(stream).toHaveBeenCalledTimes(2);
        expect(load).not.toHaveBeenCalled();
      } else expect(load).toHaveBeenCalledTimes(2);
    });

    const clip = () => new Uint8Array(new Float32Array(24000).fill(.25).buffer);
    const abortable = (signal: AbortSignal) => new Promise<never>((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new DOMException("Cancelled", "AbortError")), { once: true });
    });

    it("a manual read-aloud stops a queued automatic reply and plays only the chosen message", async () => {
      const { clips, load, reply } = setup("pocket", true, true);
      load.mockImplementation((messageId, _model, _speed, signal, range) => messageId === "new" && range?.start === 0
        ? abortable(signal) : Promise.resolve(clip()));
      reply("new", "First sentence. Second sentence. Third sentence.");
      await waitFor(() => expect(load).toHaveBeenCalledWith("new", "pocket", 1, expect.any(AbortSignal), { start: 0, end: 15 }));
      // The automatic reply is held on its first clause; read the earlier message aloud instead.
      fireEvent.click(screen.getAllByRole("button", { name: "Read message aloud" })[0]!);
      await waitFor(() => expect(clips).toHaveLength(1));
      expect(load.mock.calls.at(-1)?.[0]).toBe("planning-assistant");
      expect(load.mock.calls.filter(([id, , , , range]) => id === "new" && range?.start !== 0)).toEqual([]);
    });

    it("a host clip that never arrives is abandoned, clears the speaking state, and the next reply plays", async () => {
      const { clips, load, reply } = setup("pocket", true, true);
      load.mockImplementation((messageId, _model, _speed, _signal, range) => messageId === "hung" && range?.start === 0
        ? new Promise<never>(() => undefined) : Promise.resolve(clip()));
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        reply("hung", "Hung reply.");
        await waitFor(() => expect(screen.getByRole("button", { name: "Cancel speech preparation" })).toBeTruthy());
        await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
        await waitFor(() => expect(screen.queryByRole("button", { name: "Cancel speech preparation" })).toBeNull());
        expect(screen.queryByRole("button", { name: "Stop speech playback" })).toBeNull();
        reply("next", "Next reply.");
        await waitFor(() => expect(clips).toHaveLength(1));
        expect(load.mock.calls.at(-1)?.[0]).toBe("next");
      } finally {
        vi.useRealTimers();
      }
    });

    it("stopping a host clip that never arrives clears the speaking state and the next reply still plays", async () => {
      const { clips, load, reply } = setup("pocket", true, true);
      load.mockImplementation((messageId, _model, _speed, _signal, range) => messageId === "hung" && range?.start === 0
        ? new Promise<never>(() => undefined) : Promise.resolve(clip()));
      reply("hung", "Hung reply.");
      fireEvent.click(await screen.findByRole("button", { name: "Cancel speech preparation" }));
      await waitFor(() => expect(screen.queryByRole("button", { name: "Cancel speech preparation" })).toBeNull());
      reply("next", "Next reply.");
      await waitFor(() => expect(clips).toHaveLength(1));
      expect(load.mock.calls.at(-1)?.[0]).toBe("next");
    });

    it("a rejected prefetch surfaces only when its clause plays, and the clause after it still plays", async () => {
      const { clips, load, reply } = setup("pocket", true, true);
      load.mockImplementation((_messageId, _model, _speed, _signal, range) => range?.start === 15
        ? Promise.reject(new Error("Host clip failed")) : Promise.resolve(clip()));
      reply("new", "First sentence. Second sentence. Third sentence.");
      await waitFor(() => expect(clips).toHaveLength(2));
      expect(load.mock.calls.filter(([, , , , range]) => range?.start === 15)).toHaveLength(1);
      expect(load.mock.calls.filter(([, , , , range]) => range?.start === 32)).toHaveLength(1);
    });
  });
  it("shows a specialist with no model as an unavailable state with a setup action", async () => {
    render(<MobileApp />);
    const mesh = meshHarness.instances[0];
    mesh.profileModelMissing = async (conversationId: string) => conversationId === "conversation-b";
    act(() => mesh.enableWorkspace());
    await act(async () => { await mesh.selectConversation("conversation-b"); });
    expect(await screen.findByText("This profile needs a model")).toBeTruthy();
    expect(screen.queryByText("Conversation sync needs attention")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Open settings" }));
    expect(await screen.findByRole("dialog")).toBeTruthy();
  });

  it("edits worker profile templates without opening them in the main chat window", async () => {
    const user = userEvent.setup();
    render(<MobileApp />);
    const mesh = meshHarness.instances.at(-1)!;
    const template = { templateId: "research-agent", displayName: "Research agent", description: "", instructions: "",
      protected: false, spawnDeviceIds: ["desktop"], modelConfigId: "default", startingTemplate: null };
    mesh.profileReplica = {
      store: {
        profileTemplates: async () => [{ kind: "profile_template_put", template }],
        putProfileTemplate: async () => undefined,
        removeProfileTemplate: async () => undefined,
      },
      replication: { localCommitted: async () => undefined },
      subscribe: () => () => {},
    };
    act(() => mesh.enableWorkspace());
    await user.click(screen.getByRole("button", { name: "Avatar preferences" }));
    await user.click(await screen.findByRole("button", { name: /^Models$/ }));
    await user.click(await screen.findByRole("button", { name: /^Research agent,/ }));
    expect(await screen.findByRole("button", { name: "Delete profile" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Open chat" })).toBeNull();
    expect(mesh.calls).not.toContain("select:research-agent");
  });

  it("keeps the composer editable while the host is offline without sending a draft", async () => {
    const user = userEvent.setup();
    render(<MobileApp />);

    const input = screen.getByRole("textbox", { name: "Message to Avatar" }) as HTMLTextAreaElement;
    expect(input.disabled).toBe(false);
    expect((screen.getByRole("button", { name: "Start call" }) as HTMLButtonElement).disabled).toBe(true);
    await user.type(input, "Message for when my host connects");
    expect(input.value).toBe("Message for when my host connects");
    const send = screen.getByRole("button", { name: "Send message" }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    expect(meshHarness.instances[0]?.calls).not.toContain("prompt:undefined:Message for when my host connects");
  });

  it("locks the native page to the viewport and gives scrolling to the transcript", async () => {
    render(<MobileApp />);
    const mesh = meshHarness.instances[0];
    act(() => mesh.enableWorkspace());

    const viewport = await screen.findByTestId("mobile-app-viewport");
    const header = screen.getByRole("banner");
    const composer = screen.getByRole("form", { name: "Message composer" });
    const transcript = screen.getByRole("region", { name: "Messages" });

    expect(viewport.classList.contains("mobile-app-viewport")).toBe(true);
    expect(viewport.classList.contains("safe-area-shell")).toBe(false);
    expect(header.classList.contains("mobile-beautiful-header")).toBe(true);
    expect(viewport.querySelector(".mobile-main-stage")).toBeTruthy();
    expect(transcript.className).toContain("overflow-y-auto");
  });

  it("pins the empty Assistant composer to the keyboard's visual viewport", () => {
    const previousViewport = Object.getOwnPropertyDescriptor(window, "visualViewport");
    const visualViewport = Object.assign(new EventTarget(), {
      height: window.innerHeight,
      offsetTop: 0,
      pageTop: 0,
    });
    Object.defineProperty(window, "visualViewport", { configurable: true, value: visualViewport });
    try {
      render(<MobileApp />);
      const viewport = screen.getByTestId("mobile-app-viewport");
      act(() => {
        visualViewport.height = window.innerHeight - 90;
        visualViewport.offsetTop = 18;
        visualViewport.pageTop = 26;
        visualViewport.dispatchEvent(new Event("resize"));
      });
      expect(viewport.dataset.keyboardOpen).toBe("false");
      expect(viewport.style.getPropertyValue("--mobile-visible-top")).toBe("26px");

      act(() => {
        visualViewport.height = window.innerHeight - 300;
        visualViewport.offsetTop = 12;
        visualViewport.pageTop = 12;
        visualViewport.dispatchEvent(new Event("resize"));
      });
      expect(viewport.dataset.keyboardOpen).toBe("true");
      expect(viewport.style.getPropertyValue("--mobile-visible-height")).toBe(`${visualViewport.height}px`);
      expect(viewport.style.getPropertyValue("--mobile-visible-top")).toBe("12px");
      expect(viewport.querySelectorAll('form[aria-label="Message composer"]')).toHaveLength(1);

      act(() => {
        visualViewport.height = window.innerHeight - 90;
        visualViewport.offsetTop = 8;
        visualViewport.pageTop = 8;
        visualViewport.dispatchEvent(new Event("resize"));
      });
      expect(viewport.dataset.keyboardOpen).toBe("false");
      expect(viewport.style.getPropertyValue("--mobile-visible-top")).toBe("8px");

      act(() => {
        visualViewport.height = window.innerHeight;
        visualViewport.offsetTop = 0;
        visualViewport.pageTop = 0;
        visualViewport.dispatchEvent(new Event("resize"));
      });
      expect(viewport.dataset.keyboardOpen).toBe("false");
      expect(viewport.style.getPropertyValue("--mobile-visible-top")).toBe("0px");
    } finally {
      cleanup();
      if (previousViewport) Object.defineProperty(window, "visualViewport", previousViewport);
      else Reflect.deleteProperty(window, "visualViewport");
    }
  });

  it("keeps an existing chat inside the panned keyboard viewport and shows its latest message", async () => {
    const previousViewport = Object.getOwnPropertyDescriptor(window, "visualViewport");
    const visualViewport = Object.assign(new EventTarget(), {
      height: window.innerHeight,
      offsetTop: 0,
      pageTop: 0,
    });
    Object.defineProperty(window, "visualViewport", { configurable: true, value: visualViewport });
    try {
      render(<MobileApp />);
      const mesh = meshHarness.instances[0];
      act(() => mesh.enableWorkspace());
      const viewport = screen.getByTestId("mobile-app-viewport");
      const transcript = screen.getByRole("region", { name: "Messages" });
      Object.defineProperty(transcript, "scrollHeight", { configurable: true, value: 1200 });
      transcript.scrollTop = 0;

      act(() => {
        visualViewport.height = window.innerHeight - 300;
        visualViewport.offsetTop = 90;
        visualViewport.pageTop = 110;
        visualViewport.dispatchEvent(new Event("resize"));
      });
      const input = screen.getByRole("textbox", { name: "Message to Avatar" });
      act(() => {
        input.focus();
        input.dispatchEvent(new Event("focusin", { bubbles: true }));
      });
      expect(document.activeElement).toBe(input);
      expect(input.matches('textarea[aria-label="Message to Avatar"]')).toBe(true);
      expect(viewport.style.getPropertyValue("--mobile-visible-top")).toBe("110px");
      expect(viewport.style.getPropertyValue("--mobile-visible-height")).toBe(`${visualViewport.height}px`);
      await waitFor(() => expect(transcript.scrollTop).toBe(1200));
      // An external keyboard leaves a short native accessory bar, not a full keyboard.
      act(() => {
        visualViewport.height = window.innerHeight - 68;
        visualViewport.pageTop = 68;
        visualViewport.dispatchEvent(new Event("resize"));
      });
      expect(viewport.style.getPropertyValue("--mobile-visible-height")).toBe(`${visualViewport.height}px`);
    } finally {
      cleanup();
      if (previousViewport) Object.defineProperty(window, "visualViewport", previousViewport);
      else Reflect.deleteProperty(window, "visualViewport");
    }
  });

  it("shows only Assistant while preserving the cached conversation and durable input", async () => {
    const user = userEvent.setup(); render(<MobileApp />);
    expect(screen.queryByRole("button", { name: /Open conversations/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Shuffle suggestions" })).toBeNull();
    const mesh = meshHarness.instances[0]!;
    act(() => mesh.enableWorkspace());
    await screen.findByText("Cached planning reply");
    expect(screen.queryByRole("button", { name: "Open conversations" })).toBeNull();
    expect(screen.queryByText("Research notes")).toBeNull();
    expect(screen.queryByRole("navigation", { name: "Avatar sections" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Avatar preferences" }));
    expect(await screen.findByRole("navigation", { name: "Settings sections" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Tasks", exact: true })).toBeNull();
    expect(screen.queryByRole("button", { name: "Rename conversation" })).toBeNull();
  });

  it("opens embedded account controls from the grouped settings menu", async () => {
    const user = userEvent.setup();
    render(<MobileApp accountControl={<button type="button">Account menu</button>} />);
    expect(screen.queryByRole("button", { name: "Account menu" })).toBeNull();

    await user.click(screen.getByRole("button", { name: "Avatar preferences" }));
    await user.click(await screen.findByRole("button", { name: /^Account$/ }));
    expect(await screen.findByRole("button", { name: "Account menu" })).toBeTruthy();
  });


  it("opens a settings page and returns to the same chat draft without restarting its client", async () => {
    const user = userEvent.setup(); render(<MobileApp />);
    const mesh = meshHarness.instances[0]!;
    act(() => mesh.enableWorkspace());
    const composer = screen.getByRole("textbox", { name: "Message to Avatar" });
    await screen.findByText("Cached planning reply");
    await user.clear(composer);
    await user.type(composer, "Continue this later");
    await user.click(screen.getByRole("button", { name: "Avatar preferences" }));
    await user.click(await screen.findByRole("button", { name: /^Voice$/ }));
    expect(await screen.findByRole("switch", { name: "Read replies aloud" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Back to settings" }));
    await user.click(screen.getAllByRole("button", { name: "Back to chat" })[0]!);
    expect((composer as HTMLTextAreaElement).value).toBe("Continue this later");
    expect(await screen.findByText("Cached planning reply")).toBeTruthy();
    expect(mesh.startCalls).toBe(1);
    expect(mesh.stopCalls).toBe(0);
  });

  it("does not emit mesh-started after unmounting while startup is pending", async () => {
    const startup = deferred<void>();
    meshHarness.nextStartPromise = startup.promise;
    const { unmount } = render(<MobileApp />);

    await screen.findByRole("heading", { name: "Avatar", exact: true });
    const mesh = meshHarness.instances[0];
    expect(mesh).toBeDefined();
    expect(mesh.startCalls).toBe(1);

    unmount();
    expect(mesh.stopCalls).toBe(1);
    startup.resolve();
    await act(async () => {
      await startup.promise;
    });

    expect(meshHarness.e2eEvents.map((event) => event.kind)).not.toContain("mesh-started");
  });

  it("stops the mesh client and unsubscribes the external store on unmount", async () => {
    const { unmount } = render(<MobileApp />);

    await screen.findByRole("heading", { name: "Avatar", exact: true });
    const mesh = meshHarness.instances[0];
    expect(mesh).toBeDefined();
    expect(mesh.startCalls).toBe(1);
    expect(mesh.stopCalls).toBe(0);
    expect(mesh.listeners.size).toBe(1);

    unmount();

    expect(mesh.stopCalls).toBe(1);
    expect(mesh.listeners.size).toBe(0);
  });

  it("keeps one mesh client and subscription while typing through mesh updates", async () => {
    const user = userEvent.setup();
    render(<MobileApp />);

    const mesh = meshHarness.instances[0];
    act(() => mesh.enableWorkspace());
    await screen.findByRole("heading", { name: "Avatar", exact: true });
    const input = screen.getByPlaceholderText("Message Avatar") as HTMLTextAreaElement;
    expect(mesh).toBeDefined();
    expect(meshHarness.instances).toHaveLength(1);
    expect(mesh.startCalls).toBe(1);
    expect(mesh.subscribeCalls).toBe(1);
    expect(mesh.listeners.size).toBe(1);

    await user.click(input);
    await user.clear(input);
    await user.type(input, "stable composer");
    act(() => {
      mesh.emit();
      mesh.emit();
    });
    await user.type(input, " still stable");

    expect(meshHarness.instances).toHaveLength(1);
    expect(mesh.startCalls).toBe(1);
    expect(mesh.subscribeCalls).toBe(1);
    expect(mesh.listeners.size).toBe(1);
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe("stable composer still stable");
  });

  it("keeps composer focus and typed text while mesh snapshots refresh", async () => {
    const user = userEvent.setup();
    render(<MobileApp />);

    const mesh = meshHarness.instances[0];
    act(() => mesh.enableWorkspace());
    await screen.findByRole("heading", { name: "Avatar", exact: true });
    const input = screen.getByPlaceholderText("Message Avatar") as HTMLTextAreaElement;
    await user.click(input);
    await user.clear(input);
    await user.type(input, "draft prompt");

    expect(mesh).toBeDefined();
    act(() => {
      mesh.emit();
      mesh.emit();
    });

    expect(document.activeElement).toBe(input);
    expect(input.value).toBe("draft prompt");
  });



  it("routes workspace prompts through the durable conversation controller", async () => {
    const user = userEvent.setup();
    render(<MobileApp />);
    const mesh = meshHarness.instances[0];
    act(() => mesh.enableWorkspace());

    const input = screen.getByPlaceholderText("Message Avatar") as HTMLTextAreaElement;
    await user.clear(input);
    await user.type(input, "host-backed prompt");
    await user.click(screen.getByRole("button", { name: "Send message" }));

    expect(mesh.calls).toContain("prompt:conversation-a:host-backed prompt");
    expect(mesh.calls).not.toContain("host-backed prompt");
    expect(input.value).toBe("");
  });

  it("docks an assistant-approval card above the mobile composer, submits it, and hides after a user reply", async () => {
    const user = userEvent.setup();
    render(<MobileApp />);
    const mesh = meshHarness.instances[0];
    const approvalBlock = `\`\`\`assistant-approval\n${JSON.stringify({
      title: "Enable keep-warm mode?",
      detail: "Keep the local Ollama model loaded in memory.",
      badge: "Config change",
      summary: [{ label: "Keep model ready", value: "On", previousValue: "Off" }],
      approveLabel: "Approve & continue",
      denyLabel: "Cancel",
      approveDraft: "Approved: enable keep-warm mode.",
    })}\n\`\`\``;
    act(() => {
      const workspace = conversationWorkspaceFixture();
      workspace.projections["conversation-a"].messages = [
        conversationMessage("u-1", "conversation-a", "user", "Keep my model warm", "1"),
        conversationMessage("a-1", "conversation-a", "assistant", approvalBlock, "2"),
      ];
      mesh.enableWorkspace(workspace);
    });

    const approveButton = await screen.findByRole("button", { name: "Approve & continue" });
    expect(approveButton.className).toContain("min-h-11");
    await user.click(approveButton);

    expect(mesh.calls).toContain("prompt:conversation-a:Approved: enable keep-warm mode.");
    expect(screen.queryByRole("button", { name: "Approve & continue" })).toBeNull();
  });



  it("opens the chat of a teammate Avatar messaged from its name", async () => {
    const open = vi.fn();
    render(<MobileConversation
      busy={false} hasActiveConversation onSpeak={vi.fn()} onStopSpeaking={vi.fn()}
      onOpenAgentThread={open}
      projections={{ researcher: { conversation: { conversationId: "researcher", title: "Research", latestRunState: "complete" },
        messages: [], streaming: [], runs: [{ runId: "bot:dm-research", state: "complete" }], approvals: [] } } as never}
      messages={[{ id: "a1", role: "assistant", text: "", status: "final", parts: [{
        kind: "tool", partId: "call-0", messageId: "a1", ordinal: 0, status: "final", toolCallId: "call-0",
        toolId: "message_agent", title: "message_agent", toolStatus: "succeeded", summary: "",
        resultText: JSON.stringify({ messageAgent: [{ profileId: "researcher", deliveryId: "dm-research" }] }),
      }] as never }]}
    />);
    await userEvent.setup().click(await screen.findByRole("button", { name: /^Open Research:/ }));
    expect(open).toHaveBeenCalledWith("researcher");
  });

  it("keeps cached conversation history visible while its host is offline", async () => {
    render(<MobileApp />);
    const mesh = meshHarness.instances[0];
    act(() => {
      mesh.enableWorkspace();
      mesh.viewState = {
        ...mesh.viewState,
        connectedDevices: [],
        llmDevices: [],
        selectedDeviceId: undefined,
        workspaceStatus: "offline",
      };
      mesh.emit();
    });

    await screen.findByText("Host offline");
    expect(screen.getByText("Cached planning reply")).toBeTruthy();
  });



  it("keeps queued changes out of the transcript while showing conflict and reset state", async () => {
    render(<MobileApp />);
    const mesh = meshHarness.instances[0];
    act(() => {
      const workspace = conversationWorkspaceFixture();
      workspace.outbox = [{
        commandId: "rename-command",
        conversationId: "conversation-a",
        expectedAction: "conversation.renamed",
        state: "pending",
        attempts: 0,
      }];
      mesh.enableWorkspace(workspace);
    });
    expect(screen.queryByText("Waiting for your computer")).toBeNull();
    expect(screen.getByText("Syncing")).toBeTruthy();

    act(() => {
      mesh.viewState.workspace.outbox[0]!.state = "failed";
      mesh.viewState.workspace.outbox[0]!.retryable = true;
      mesh.emit();
    });
    expect(screen.queryByText("Waiting for your computer")).toBeNull();

    act(() => {
      mesh.viewState = {
        ...mesh.viewState,
        workspaceStatus: "error",
        workspace: {
          ...mesh.viewState.workspace,
          outbox: [],
          errors: [{
            kind: "workspace_error",
            code: "conflict",
            message:
              "SQLITE_BUSY /Users/private/conversations.sqlite prompt=private-content",
          }],
        },
      };
      mesh.emit();
    });
    expect(await screen.findByText("Conversation changed on another device")).toBeTruthy();
    expect(document.body.textContent).not.toContain("/Users/private");
    expect(document.body.textContent).not.toContain("private-content");

    act(() => {
      mesh.viewState = {
        ...mesh.viewState,
        workspace: {
          ...mesh.viewState.workspace,
          errors: [{
            kind: "workspace_error",
            code: "snapshot_required",
            message:
              "snapshot /Users/private/conversations.sqlite prompt=private-content",
          }],
        },
      };
      mesh.emit();
    });
    expect(await screen.findByText("Conversation view reset")).toBeTruthy();
    expect(document.body.textContent).not.toContain("/Users/private");
    expect(document.body.textContent).not.toContain("private-content");
  });

  it("shows the Beautiful UI thinking animation and live client tokens without delivery receipts", async () => {
    render(<MobileApp />);
    const mesh = meshHarness.instances[0];
    const workspace = conversationWorkspaceFixture();
    const projection = workspace.projections["conversation-a"];
    projection.messages = [
      conversationMessage("prompt", "conversation-a", "user", "Say hello", "1"),
      { ...conversationMessage("reply", "conversation-a", "assistant", "", "2"), status: "streaming" },
    ];
    projection.runs = [{
      runId: "conversation-a-run",
      conversationId: "conversation-a",
      userMessageId: "prompt",
      assistantMessageId: "reply",
      requestedByDeviceId: "mobile",
      harnessKind: "hermes",
      state: "running",
      startedAt: "2026-07-24T12:05:00.000Z",
      finishedAt: null,
      errorCode: null,
      errorMessage: null,
    }];
    act(() => mesh.enableWorkspace(workspace));
    const thinkingLabel = await screen.findByText("Responding");
    expect(thinkingLabel.closest("[role='status']")?.querySelectorAll("[style*='pixel-on']")).toHaveLength(9);
    expect(screen.queryByText("Delivered")).toBeNull();

    act(() => {
      projection.streaming = [{
        conversationId: "conversation-a",
        runId: "conversation-a-run",
        messageId: "reply",
        throughSequence: 1,
        text: "Hello",
        parts: [],
      }];
      mesh.viewState = { ...mesh.viewState, workspace: { ...workspace } };
      mesh.emit();
    });
    expect(await screen.findByText("Hello")).toBeTruthy();
    expect(document.querySelector("[data-stream-status='streaming']")).toBeTruthy();
    expect(screen.queryByText("Delivered")).toBeNull();

    act(() => {
      projection.streaming = [{ ...projection.streaming[0]!, throughSequence: 2, text: "Hello there" }];
      mesh.viewState = { ...mesh.viewState, workspace: { ...workspace } };
      mesh.emit();
    });
    expect(await screen.findByText("Hello there")).toBeTruthy();
  });

  it("projects paired-host localRuntime readiness, offline/unsupported states, and host switches without installing runtimes", async () => {
    const user = userEvent.setup();
    render(<MobileApp />);
    const mesh = meshHarness.instances.at(-1)!;
    mesh.hostCatalogByDevice = {
      desktop: {
        version: 1,
        deviceId: "desktop",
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
          totalRamBytes: 64 * 1024 ** 3,
          availableRamBytes: 42 * 1024 ** 3,
          totalVramBytes: 24 * 1024 ** 3,
          reason: "Recommended Qwen3.5 4B (cuda) is ready.",
        },
      },
      "mac-host": {
        version: 1,
        deviceId: "mac-host",
        connections: [],
      },
    };
    mesh.viewState = {
      ...mesh.viewState,
      connectedDevices: [
        device("desktop", "Studio PC", ["assistant.conversation.v1"]),
        device("mac-host", "Older Mac", ["assistant.conversation.v1"]),
      ],
    };
    act(() => mesh.emit());

    await user.click(screen.getByRole("button", { name: "Avatar preferences" }));
    await user.click(await screen.findByRole("button", { name: /Devices/ }));

    const runtimeCard = await screen.findByRole("status", { name: "Host local inference status" });
    await waitFor(() => expect(runtimeCard.textContent).toContain("Ready"));
    expect(runtimeCard.textContent).toContain("qwen3.5-4b-q8");
    expect(runtimeCard.textContent).toContain("CUDA (b12600)");
    expect(runtimeCard.textContent).toContain("nothing is installed on this device");
    expect(screen.queryByRole("button", { name: /Install|Download|Apply/ })).toBeNull();
    expect(screen.getByText("Older Mac")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Older Mac/ })).toBeNull();

    await user.click(screen.getByRole("button", { name: "Back to chat" }));
    act(() => mesh.selectDevice("mac-host"));

    await user.click(screen.getByRole("button", { name: "Avatar preferences" }));
    await user.click(await screen.findByRole("button", { name: /Devices/ }));
    const switchedCard = await screen.findByRole("status", { name: "Host local inference status" });
    await waitFor(() => expect(switchedCard.textContent).toContain("Unsupported"));
    expect(switchedCard.textContent).toContain("Older Mac does not report managed local inference status yet");
    expect(mesh.calls.filter((call) => call.startsWith("model:"))).toEqual([]);

    act(() => {
      mesh.viewState = { ...mesh.viewState, connectedDevices: [device("desktop", "Studio PC", ["assistant.conversation.v1"])] };
      mesh.emit();
    });
    await waitFor(() => expect(screen.getByRole("status", { name: "Host local inference status" }).textContent).toContain("Host offline"));
  });

  it("shows a host as ready when an engine Hermes does not manage serves its model", async () => {
    const user = userEvent.setup();
    render(<MobileApp />);
    const mesh = meshHarness.instances.at(-1)!;
    mesh.hostCatalogByDevice = { desktop: {
      version: 1, deviceId: "desktop",
      connections: [{ connectionId: "strata", provider: "strata", name: "Strata", kind: "local", configured: true,
        models: [{ model: "qwen4-9b", ready: true }] }],
      localRuntime: { supported: true, running: false, mode: "auto", autoStatus: "eligible" },
    } };
    mesh.viewState = { ...mesh.viewState, connectedDevices: [device("desktop", "Studio PC", ["assistant.conversation.v1"])] };
    act(() => mesh.emit());
    await user.click(screen.getByRole("button", { name: "Avatar preferences" }));
    await user.click(await screen.findByRole("button", { name: /Devices/ }));
    const card = await screen.findByRole("status", { name: "Host local inference status" });
    await waitFor(() => expect(card.textContent).toContain("Ready"));
    // The host did not say which model answers chats, so none is named.
    expect(card.textContent).toContain("1 local model ready");
    expect(card.textContent).not.toContain("qwen4-9b");
    expect(card.textContent).not.toContain("Not running");
  });

  it("follows a computer that can answer when the signed-in device cannot run a model", async () => {
    const user = userEvent.setup();
    render(<MobileApp />);
    const mesh = meshHarness.instances.at(-1)!;
    mesh.viewState = {
      ...mesh.viewState,
      enrolledHostDeviceId: "macbook",
      selectedDeviceId: undefined,
      enrollmentStatus: "enrolled",
      connectedDevices: [
        device("macbook", "MacBook Pro", ["assistant.desktop.presence"]),
      ],
      llmDevices: [],
      conversationHostCandidates: [
        device("windows-host", "WINDOWS-HOST", ["assistant.conversation.v1"]),
      ],
    };
    act(() => mesh.emit());

    await waitFor(() => expect(mesh.calls).toContain("select-device:windows-host"));
    expect(mesh.viewState.enrolledHostDeviceId).toBe("windows-host");

    await user.click(screen.getByRole("button", { name: "Avatar preferences" }));
    expect(mesh.calls.filter((call) => call.startsWith("catalog:"))).toEqual([]);

    await user.click(await screen.findByRole("button", { name: /Devices/ }));
    expect(screen.queryByText(/client mode/i)).toBeNull();
    expect(screen.queryByRole("button", { name: /Switch to/ })).toBeNull();
    expect(screen.getAllByText("MacBook Pro").length).toBeGreaterThan(0);
    expect(screen.getAllByText("WINDOWS-HOST").length).toBeGreaterThan(0);
  });
});

function conversationWorkspaceFixture() {
  const planning = { ...conversationSummary("conversation-a", "Avatar", "Cached planning reply"), conversationMode: "assistant" as const };
  const research = conversationSummary("conversation-b", "Research", "Research notes");
  return {
    activeConversationId: planning.conversationId,
    conversations: [planning, research],
    projections: {
      [planning.conversationId]: {
        conversation: planning,
        members: [],
        messages: [
          conversationMessage("planning-user", planning.conversationId, "user", "Plan the release", "1"),
          conversationMessage("planning-assistant", planning.conversationId, "assistant", "Cached planning reply", "2"),
        ],
        runs: [],
        approvals: [],
        streaming: [],
        historyHasMore: false,
        historyHighWaterCursor: "2",
      },
      [research.conversationId]: {
        conversation: research,
        members: [],
        messages: [
          conversationMessage("research-assistant", research.conversationId, "assistant", "Research notes", "1"),
        ],
        runs: [],
        approvals: [],
        streaming: [],
        historyHasMore: true,
        historyHighWaterCursor: "1",
      },
    },
    drafts: {
      [planning.conversationId]: "draft for planning",
      [research.conversationId]: "draft for research",
    },
    outbox: [] as Array<{
      commandId: string;
      conversationId: string;
      expectedAction: string;
      state: "pending" | "sending" | "failed";
      attempts: number;
      lastError?: string;
    }>,
    appliedCursor: "2",
    hintedCursor: "2",
    errors: [] as Array<{
      kind: "workspace_error";
      code: string;
      message: string;
    }>,
  };
}

function conversationSummary(conversationId: string, title: string, latestPreview: string) {
  return {
    conversationId,
    conversationMode: "chat",
    hostDeviceId: "desktop",
    hostEpoch: "host-epoch",
    title,
    titleSource: "user",
    visibility: "all_paired_devices",
    revision: "1",
    headCursor: "2",
    latestMessageOrdinal: "2",
    latestMessageId: `${conversationId}-latest`,
    latestPreview,
    latestRunState: "complete",
    createdByDeviceId: "mobile",
    createdAt: "2026-07-24T12:00:00.000Z",
    updatedAt: "2026-07-24T12:05:00.000Z",
    archivedAt: null,
  };
}

function conversationMessage(
  messageId: string,
  conversationId: string,
  role: "user" | "assistant" | "system",
  text: string,
  messageOrdinal: string,
) {
  return {
    messageId,
    conversationId,
    messageOrdinal,
    role,
    authorDeviceId: role === "user" ? "mobile" : "desktop",
    commandId: role === "user" ? `${messageId}-command` : null,
    runId: `${conversationId}-run`,
    status: "final",
    text,
    finishReason: "stop",
    createdAt: "2026-07-24T12:05:00.000Z",
    finalizedAt: "2026-07-24T12:05:01.000Z",
    parts: [],
  };
}

function harnessDescriptor(hostDeviceId: string, profileId: string, displayName: string, extra: { protected?: boolean } = {}) {
  return {
    harnessId: `hermes:${hostDeviceId}:${profileId}`, profileId, hostDeviceId, authorityEpoch: `authority-${hostDeviceId}`,
    displayName, status: "ready" as const, features: ["chat" as const], protected: extra.protected ?? false,
    provider: "ollama", selectedModel: "qwen3.5:0.8b", availableModels: ["qwen3.5:0.8b", "qwen3.5:2b"],
    revision: 1, updatedAt: "2026-07-03T00:00:00.000Z",
  };
}

function device(deviceId: string, displayName: string, capabilityIds: string[]) {
  return {
    deviceId,
    displayName,
    platform: "browser" as const,
    arch: "test",
    hostname: displayName,
    trust: "paired" as const,
    lastSeenAt: "2026-07-03T00:00:00.000Z",
    capabilities: capabilityIds.map((id) => ({
      id,
      label: id,
      kind: id === "assistant.conversation.v1" ? "llm" as const : "client" as const,
      permissions: ["read" as const],
      risk: "low" as const,
      inputSchema: {},
      policy: "allow" as const,
      source: "test",
      staleAfterMs: 120_000,
      observedAt: "2026-07-03T00:00:00.000Z"
    }))
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((promiseResolve, promiseReject) => {
    resolve = promiseResolve;
    reject = promiseReject;
  });
  return { promise, resolve, reject };
}
