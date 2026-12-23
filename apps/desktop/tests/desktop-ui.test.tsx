// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StrictMode } from "react";
import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { DesktopPresentationContext } from "../src/assistantPresentation.js";
import { DesktopConversationWorkspaceController } from "../src/desktopConversationWorkspaceController.js";
import type { AssistantOpenRtcSession } from "@assistant/core/auth";
import type { AssistantPresentation } from "@assistant/core/presentation";
import { DesktopApp } from "../src/ui.js";
import { loadNativePairingIdentity } from "../src/tauriBridge.js";
import { ConversationHostService } from "../src/conversationHostService.js";
import { ConversationWorkspaceHostProtocol } from "../src/conversationWorkspaceHostProtocol.js";
import { ASSISTANT_CONVERSATION_WORKSPACE_PROTOCOL_VERSION, InMemoryConversationWorkspaceClientStore, createDeviceSigningIdentity, signConversationWorkspaceEnvelope, type ConversationDeviceEnrollmentResult } from "@assistant/core/conversation";
import { createDesktopClientEnrollmentRequest, verifyDesktopEnrollmentResult } from "../src/desktopClientEnrollment.js";
import { TauriHermesHarnessAdapter } from "../src/tauriBridge.js";
import { BrowserCallAudio, LocalTtsEngine } from "@assistant/core/browser";
import { mockTranscriptViewport, renderTranscript as render } from "./transcriptViewport.js";

const meshHarness = vi.hoisted(() => ({
  instances: [] as Array<{
    emit(): void;
    setSnapshot(snapshot: unknown): void;
    selectedModel: string;
    startCalls: number;
    stopCalls: number;
    subscribeCalls: number;
    listenerActive: boolean;
    receive(message: unknown): Promise<void>;
  }>,
  sentWorkspace: [] as Array<any>,
  sentEnrollments: [] as ConversationDeviceEnrollmentResult[],
  nextStartPromise: null as Promise<void> | null,
  nextStopPromise: null as Promise<void> | null,
  capabilityAnnouncements: [] as unknown[],
  e2eEnabled: false,
  e2eEvents: [] as Array<{ kind: string; detail: Record<string, unknown> }>,
}));

const workspaceHarness = vi.hoisted(() => ({ log: undefined as import("./support/turnLog.js").TurnLog | undefined }));

const speechHarness = vi.hoisted(() => ({
  readPreferences: vi.fn(async () => ({ autoResponse: false })),
  invoke: vi.fn<(command: string, args?: Record<string, unknown>) => Promise<unknown>>(),
  listen: vi.fn<(event: string) => Promise<() => void>>(),
}));

vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...await importOriginal<typeof import("@tauri-apps/api/core")>(),
  isTauri: () => true,
  invoke: (command: string, args?: Record<string, unknown>) => speechHarness.invoke(command, args),
}));

vi.mock("../src/components/DesktopWindowControls.js", () => ({ DesktopWindowControls: () => null, startWindowDrag: () => undefined, toggleWindowSize: () => undefined }));

vi.mock("@tauri-apps/api/event", () => ({
  listen: (event: string) => speechHarness.listen(event),
  emitTo: async () => undefined,
}));

const tauriHarness = vi.hoisted(() => ({
  cloudConfigured: undefined as boolean | undefined,
  replica: vi.fn<(request: { type: string; conversationId?: string }) => Promise<unknown>>(),
  nativeEnvironment: false,
  computerUseReady: false,
  harnessStart: vi.fn(async (_model: string) => undefined),
  harnessStop: vi.fn(async () => undefined),
  permissionRequested: false,
  permissionDecision: vi.fn(async () => undefined),
  chatWithOllama: vi.fn(async (_model: string, prompt: string) => `local reply: ${prompt}`),
  chatWithHermes: vi.fn(async (prompt: string) => `hermes reply: ${prompt}`),
  getOllamaStatus: vi.fn(async (selectedModel?: string) => ({
    installed: true,
    serverReachable: true,
    models: ["qwen3.5:2b"],
    recommendedModel: "qwen3.5:2b",
    selectedModel: selectedModel ?? "qwen3.5:2b",
    status: "ready",
  })),
  installOllama: vi.fn(async () => true),
  pullOllamaModel: vi.fn(async () => true),
  autoUpdateHermes: vi.fn(async () => null),
  getHermesStatus: vi.fn(async () => ({
    installed: true,
    version: "0.19.0",
    python: "3.13",
    status: "ready",
    missingSetup: [],
    home: "/tmp/hermes",
    message: "Hermes ready",
  })),
  installHermes: vi.fn(async () => ({
    installed: true,
    version: "0.19.0",
    python: "3.13",
    status: "ready",
    missingSetup: [],
    home: "/tmp/hermes",
    message: "Hermes ready",
  })),
  configureHermesFeature: vi.fn(async () => ({
    feature: "computer_use" as const,
    supported: true,
    configured: true,
  })),
  probeHermesGateway: vi.fn(async (_method: string, _params: Record<string, unknown>) => ({ enabled: false, available: false })),
  harnessProfiles: [{ profileId: "default", supportsWake: false }],
  controlHermesGateway: vi.fn(async (_method: string, _params: Record<string, unknown>) => ({ started: true, capture: "local", status: "recording" })),
  gatewayListeners: [] as Array<(event: { type: string; sessionId?: string; payload?: Record<string, unknown> }) => void>,
  progressListeners: [] as Array<(event: {
    model: string;
    status: string;
    digest?: string | null;
    total?: number | null;
    completed?: number | null;
  }) => void>,
  hermesProgressListeners: [] as Array<(event: {
    step: string;
    status: "info" | "success" | "error";
    message: string;
  }) => void>,
}));

vi.mock("../src/e2e.js", () => ({
  emitE2eEvent: vi.fn((kind: string, detail: Record<string, unknown> = {}) => {
    meshHarness.e2eEvents.push({ kind, detail });
  }),
  isE2eEnabled: () => meshHarness.e2eEnabled,
  loadDesktopE2eRuntimeConfig: vi.fn(async () => null),
}));

vi.mock("../src/nativeExecutorStore.js", async () => {
  const { InMemoryExecutorStore } = await import("@assistant/core/conversation");
  return { NativeExecutorStore: class extends InMemoryExecutorStore {} };
});

vi.mock("../src/tauriBridge.js", () => ({
  strataEngine: vi.fn(async () => null),
  getRuntimeInstallations: vi.fn(async () => null),
  getBackgroundServiceStatus: vi.fn(async () => null),
  nativeAppMaintenance: vi.fn(async () => { throw new Error("Unexpected host maintenance request"); }),
  getAssistantSetupStatus: vi.fn(async () => null),
  subscribeAssistantSetup: vi.fn(async () => () => undefined),
  subscribeComponentDownload: vi.fn(async () => () => undefined),
  vramBudget: vi.fn(async () => null),
  prepareVramCappedOllamaModel: vi.fn(async (model: string) => model),
  prepareAssistantSetup: vi.fn(async () => null),
  isTauriEnvironment: () => tauriHarness.nativeEnvironment,
  fastLlama: async () => null,
  invokeNativeHistoryReplica: tauriHarness.replica,

  getNativeHermesWorkspace: vi.fn(async () => null),
  probeHermesGateway: tauriHarness.probeHermesGateway,
  controlHermesGateway: tauriHarness.controlHermesGateway,
  subscribeHermesGatewayEvents: vi.fn(async (listener: (event: { type: string; sessionId?: string; payload?: Record<string, unknown> }) => void) => {
    tauriHarness.gatewayListeners.push(listener);
    return () => {
      tauriHarness.gatewayListeners = tauriHarness.gatewayListeners.filter((candidate) => candidate !== listener);
    };
  }),
  createTauriHermesManagementAdapter: () => ({
    capabilities: async () => ({ version: "0.19.0", acp: true, profiles: true, jobsApi: true, wakeWord: true, voiceMode: true, computerUse: true, localModels: true, unsupportedReasons: {} }),
    harnesses: async (hostDeviceId: string, authorityEpoch: string) => tauriHarness.harnessProfiles.map(({ profileId, supportsWake }) => ({
      harnessId: `harness:${hostDeviceId}:${profileId}`, profileId, hostDeviceId,
      authorityEpoch, displayName: "Hermes", status: "ready", features: ["chat", "jobs", ...(supportsWake ? ["wake_word"] : [])],
      hermesVersion: "0.19.0", revision: 0, updatedAt: new Date().toISOString(),
    })),
    listJobs: async () => [],
    modelStatus: async () => ({ supported: false, provider: "ollama", availableModels: [] }),
    listProfiles: async () => [{
      profileId: "default", displayName: "Hermes", active: true,
      gatewayRunning: true, model: "qwen3.5:2b",
    }],
    featureStatus: async () => [
      { feature: "wake_word", supported: false, configured: false, reason: "Awaiting a stable Hermes endpoint." },
      { feature: "voice_mode", supported: false, configured: false, reason: "Awaiting a stable Hermes endpoint." },
      { feature: "computer_use", supported: true, configured: false, running: false, configuration: { installed: true, canGrant: true, ready: tauriHarness.computerUseReady } },
    ],
    configureFeature: tauriHarness.configureHermesFeature,
  }),
  loadNativeDesktopDeviceId: vi.fn(async () => "desktop"),
  loadNativeDesktopComputerName: vi.fn(async () => undefined),
  loadNativeToolResultImage: vi.fn(async () => null),
  openNativeReport: vi.fn(async () => undefined),
  listNativePairedConversationDevices: vi.fn(async () => []),
  getNativePairedConversationDevice: vi.fn(async () => null),
  pairNativeConversationDevice: vi.fn(async () => true),
  loadNativePairingIdentity: vi.fn(async () => null),
  storeNativePairingIdentity: vi.fn(async () => true),
  listNativeFabricPendingApprovals: vi.fn(async () => []),
  autoUpdateHermes: tauriHarness.autoUpdateHermes,
  getNativeFabricStatus: vi.fn(async () => ({
    databaseOk: true,
    schemaVersion: 1,
    catalogRevision: 1,
    activeLeases: 2,
    activeTools: 5,
    pendingProposals: 0,
    unacknowledgedOutbox: 0,
    auditChainOk: true,
    warnings: [],
  })),
  getNativeConversationWorkspaceDiagnostics: vi.fn(async () => null),
  retryNativeConversationWritableStorage: vi.fn(async () => ({
    recovered: false,
    writable: false,
  })),
  getSpeechModelStatus: vi.fn(async () => null),
  installSpeechModel: vi.fn(async () => null),
  cancelSpeechModelInstall: vi.fn(async () => undefined),
  transcribeLocalSamples: vi.fn(async () => null),
  subscribeSpeechModelProgress: vi.fn(async () => () => undefined),
  TauriHermesHarnessAdapter: class {
    constructor(private readonly selectedModel: () => string) {}
    readonly metadata = {
      id: "hermes-desktop-ui-test",
      name: "Hermes desktop UI test",
      version: "0.19.0",
      hosting: "desktop",
      capabilities: {
        sessions: true,
        sessionLoad: true,
        streaming: true,
        cancellation: true,
        permissions: true,
        toolBroker: true,
        crashRecovery: true,
      },
    };
    async doctor() { return { ready: true, installed: true, version: "0.19.0", message: "Hermes ready", missingSetup: [] }; }
    async diagnostics() { return { healthy: true, running: true, recoverable: true, details: {} }; }
    // Native profile reads; the fleet falls back to Hermes' own names without them.
    async manageModels() {
      const configured = tauriHarness.cloudConfigured;
      if (configured === undefined) return { status: "unsupported" as const, connections: [] };
      return {
        status: "ok" as const,
        connections: [{ id: "openrouter", configured, health: configured ? "configured" : "not_configured" }],
      };
    }
    async *install() {}
    async start() { await tauriHarness.harnessStart(this.selectedModel()); }
    async recover() {}
    async configureToolBroker() {}
    async listSessions() { return []; }
    async createSession() { return "session-test"; }
    async loadSession(sessionId: string) { return { sessionId }; }
    async *prompt(sessionId: string, input: { text: string; requestId: string }) {
      if (tauriHarness.permissionRequested) yield {
        kind: "permission", sessionId, requestId: input.requestId, permissionRequestId: "permission-ui",
        payload: { params: { toolCall: { title: "Read the disposable fixture", toolCallId: "fixture-read", kind: "read" },
          description: "Allow the assistant to inspect the disposable fixture?",
          options: [{ optionId: "allow_once", kind: "allow_once", name: "Allow once" }, { optionId: "deny_once", kind: "deny_once", name: "Deny" }] } },
      };
      yield { kind: "complete", sessionId, requestId: input.requestId, text: await tauriHarness.chatWithHermes(input.text) };
    }
    async cancel() {}
    async respondToPermission() { await tauriHarness.permissionDecision(); }
    async stop() { await tauriHarness.harnessStop(); }
  },
  chatWithHermes: tauriHarness.chatWithHermes,
  chatWithOllama: tauriHarness.chatWithOllama,
  getHermesStatus: tauriHarness.getHermesStatus,
  getOllamaStatus: tauriHarness.getOllamaStatus,
  installHermes: tauriHarness.installHermes,
  installOllama: tauriHarness.installOllama,
  startOllama: vi.fn(async () => true),
  pullOllamaModel: tauriHarness.pullOllamaModel,
  subscribeOllamaProgress: vi.fn(async (listener: (event: {
    model: string;
    status: string;
    digest?: string | null;
    total?: number | null;
    completed?: number | null;
  }) => void) => {
    tauriHarness.progressListeners.push(listener);
    return () => {
      tauriHarness.progressListeners = tauriHarness.progressListeners.filter((candidate) => candidate !== listener);
    };
  }),
  subscribeHermesProgress: vi.fn(async (listener: (event: {
    step: string;
    status: "info" | "success" | "error";
    message: string;
  }) => void) => {
    tauriHarness.hermesProgressListeners.push(listener);
    return () => {
      tauriHarness.hermesProgressListeners = tauriHarness.hermesProgressListeners.filter((candidate) => candidate !== listener);
    };
  }),
}));

// Without the native store, a turn written here goes into an in-memory log and the
// host service admits it from there. The native-environment tests keep the real wiring.
vi.mock("../src/replicatedHistory/desktopHistoryReplication.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/replicatedHistory/desktopHistoryReplication.js")>();
  const { TurnLog } = await import("./support/turnLog.js");
  return {
    createDesktopHistoryReplication: async (options: Parameters<typeof actual.createDesktopHistoryReplication>[0]) => {
      if (tauriHarness.nativeEnvironment) return actual.createDesktopHistoryReplication(options);
      const log = new TurnLog({}, options.hostDeviceId);
      return {
        execution: log.execution,
        readLog: async () => (workspaceHarness.log = log).readLog(),
        store: {
          profileTemplates: async () => [],
          modelConfigs: async () => tauriHarness.cloudConfigured === undefined ? [] : [{
            kind: "model_config_put", configId: "default", name: "Cloud",
            entries: [{ kind: "cloud", provider: "openrouter", model: "test/model" }],
          }],
          accountDevices: async () => [],
        },
        subscribe: () => () => undefined,
        hasRemoteExecutor: async () => false,
        transcript: async () => null,
        newlySettledPeers: () => [],
        refreshPairings: async () => undefined,
      };
    },
  };
});

vi.mock("../src/meshHost.js", () => {
  class FakeDesktopMeshHost {
    private listener?: (snapshot: ReturnType<typeof snapshot>) => void;
    private currentSnapshot = snapshot();
    selectedModel: string;
    startCalls = 0;
    stopCalls = 0;
    subscribeCalls = 0;
    readonly deviceId = "desktop";
    readonly runtime = "auto";
    readonly subscribe = (listener: () => void): (() => void) => {
      this.subscribeCalls += 1;
      this.listener = () => listener();
      return () => {
        this.listener = undefined;
      };
    };
    readonly getSnapshot = () => this.currentSnapshot;
    get listenerActive(): boolean {
      return Boolean(this.listener);
    }

    constructor(_config: unknown, selectedModel: string) {
      this.selectedModel = selectedModel;
      meshHarness.instances.push(this);
    }

    onSnapshot(listener: (snapshot: ReturnType<typeof snapshot>) => void): () => void {
      this.listener = listener;
      listener(this.currentSnapshot);
      return () => {
        this.listener = undefined;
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
      if (meshHarness.nextStopPromise) {
        return meshHarness.nextStopPromise;
      }
      return undefined;
    }

    async setAssistantCapabilities(capabilities: unknown): Promise<void> {
      meshHarness.capabilityAnnouncements.push(capabilities);
    }

    async updateAuth(): Promise<void> {}

    setHarnessHandler(): void {}
    private conversationHandler?: (message: any) => void | Promise<void>;
    setConversationHandler(handler?: (message: any) => void | Promise<void>): void { this.conversationHandler = handler; }
    async receive(message: unknown): Promise<void> { await this.conversationHandler?.(message); }
    async sendConversationWorkspaceEnvelope(envelope: unknown): Promise<void> { meshHarness.sentWorkspace.push(envelope); }
    async sendConversationDeviceEnrollmentResult(result: ConversationDeviceEnrollmentResult): Promise<void> { meshHarness.sentEnrollments.push(result); }

    async sendHarnessMessage(): Promise<void> {}

    setModel(model: string): void {
      this.selectedModel = model;
    }

    setSnapshot(next: ReturnType<typeof snapshot>): void {
      this.currentSnapshot = next;
    }

    emit(): void {
      this.listener?.(this.currentSnapshot);
    }
  }

  return {
    desktopDisplayName: (configured: string, osComputerName?: string) => osComputerName || configured,
    DesktopMeshHost: FakeDesktopMeshHost,
    createDesktopMeshHostFromEnv: (selectedModel: string) => new FakeDesktopMeshHost({
      apiKey: "pk_test_desktop_ui",
      deviceId: "desktop",
      displayName: "Desktop",
      runtime: "auto",
    }, selectedModel),
  };
});

beforeEach(() => {
  localStorage.setItem("assistant.desktop.onboarding.v1", JSON.stringify({
    version: 1,
    completed: true,
    completedSteps: ["install", "models", "defaults", "account", "voice", "developerApi"],
  }));
  mockTranscriptViewport();
  meshHarness.e2eEnabled = false;
  tauriHarness.nativeEnvironment = false;
  tauriHarness.cloudConfigured = undefined;
  speechHarness.readPreferences.mockReset();
  speechHarness.readPreferences.mockResolvedValue({ autoResponse: false });
  speechHarness.invoke.mockReset();
  speechHarness.listen.mockReset();
  speechHarness.listen.mockResolvedValue(() => undefined);
  speechHarness.invoke.mockImplementation(async (command, args) => {
    if (command === "assistant_desktop_tts_setup_status") return {
      installed: true, model: args?.model, state: "complete", stage: "installed", message: "Voice ready.", defaultVoice: true,
    };
    if (command === "assistant_desktop_tts_preferences") {
      return typeof args?.enabled === "boolean"
        ? { autoResponse: args.enabled }
        : speechHarness.readPreferences();
    }
    if (command === "assistant_desktop_tts_prepare"
      || command === "assistant_desktop_tts_play"
      || command === "assistant_desktop_tts_stop") return undefined;
    throw new Error(`Unexpected native command: ${command}`);
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.mocked(loadNativePairingIdentity).mockResolvedValue(null);
  localStorage.clear();
  delete (globalThis as any).__TAURI_INTERNALS__;
  meshHarness.sentWorkspace.length = 0;
  meshHarness.sentEnrollments.length = 0;
  meshHarness.instances.length = 0;
  meshHarness.nextStartPromise = null;
  meshHarness.nextStopPromise = null;
  meshHarness.capabilityAnnouncements.length = 0;
  meshHarness.e2eEvents.length = 0;
  workspaceHarness.log = undefined;
  tauriHarness.chatWithOllama.mockClear();
  tauriHarness.chatWithHermes.mockClear();
  tauriHarness.harnessStart.mockClear();
  tauriHarness.harnessStop.mockClear();
  tauriHarness.permissionRequested = false;
  tauriHarness.permissionDecision.mockReset();
  tauriHarness.permissionDecision.mockResolvedValue(undefined);
  tauriHarness.autoUpdateHermes.mockReset();
  tauriHarness.autoUpdateHermes.mockResolvedValue(null);
  tauriHarness.installOllama.mockReset();
  tauriHarness.installOllama.mockResolvedValue(true);
  tauriHarness.pullOllamaModel.mockReset();
  tauriHarness.pullOllamaModel.mockResolvedValue(true);
  tauriHarness.getHermesStatus.mockReset();
  tauriHarness.getHermesStatus.mockResolvedValue({
    installed: true,
    version: "0.19.0",
    python: "3.13",
    status: "ready",
    missingSetup: [],
    home: "/tmp/hermes",
    message: "Hermes ready",
  });
  tauriHarness.installHermes.mockReset();
  tauriHarness.installHermes.mockResolvedValue({
    installed: true,
    version: "0.19.0",
    python: "3.13",
    status: "ready",
    missingSetup: [],
    home: "/tmp/hermes",
    message: "Hermes ready",
  });
  tauriHarness.configureHermesFeature.mockClear();
  tauriHarness.computerUseReady = false;
  tauriHarness.harnessProfiles = [{ profileId: "default", supportsWake: false }];
  tauriHarness.probeHermesGateway.mockReset();
  tauriHarness.probeHermesGateway.mockResolvedValue({ enabled: false, available: false });
  tauriHarness.controlHermesGateway.mockClear();
  tauriHarness.gatewayListeners.length = 0;
  tauriHarness.getOllamaStatus.mockReset();
  tauriHarness.getOllamaStatus.mockImplementation(async (selectedModel?: string) => ({
    installed: true,
    serverReachable: true,
    models: ["qwen3.5:2b"],
    recommendedModel: "qwen3.5:2b",
    selectedModel: selectedModel ?? "qwen3.5:2b",
    status: "ready",
  }));
  tauriHarness.progressListeners.length = 0;
  tauriHarness.hermesProgressListeners.length = 0;
});

describe("DesktopApp", () => {
  it("serves another device's enrollment request from this desktop", async () => {
    const desktop = await createDeviceSigningIdentity("desktop");
    vi.mocked(loadNativePairingIdentity).mockResolvedValue(desktop);
    render(<DesktopApp />);
    await screen.findByText("Avatar: Ready", { selector: "[role=status]" });
    const mesh = meshHarness.instances.at(-1)!;
    const phone = await createDeviceSigningIdentity("phone");
    const { request, requestId } = await createDesktopClientEnrollmentRequest(desktop.deviceId, phone);
    await act(async () => { await mesh.receive({ type: "device_enrollment_request", payload: request }); });
    await waitFor(() => expect(meshHarness.sentEnrollments.at(-1)?.targetDeviceId).toBe(phone.deviceId));
    const verified = await verifyDesktopEnrollmentResult({
      signed: meshHarness.sentEnrollments.at(-1)!.result, requestId, hostDeviceId: desktop.deviceId,
      localDeviceId: phone.deviceId, pinnedHostSigningPublicKey: desktop.publicKey,
    });
    expect(verified.accepted).toBe(true);
  });

  it.each(["confirmed", "failed"])("keeps a saved permission visible until native delivery is %s", async (outcome) => {
    const reply = deferred<string>();
    const delivery = deferred<void>();
    tauriHarness.permissionRequested = true;
    tauriHarness.chatWithHermes.mockReturnValueOnce(reply.promise);
    tauriHarness.permissionDecision.mockReturnValueOnce(delivery.promise);
    const user = userEvent.setup();
    const view = render(<DesktopApp />);
    try {
      await screen.findByText("Avatar: Ready", { selector: "[role=status]" });
      await user.type(screen.getByPlaceholderText("Message Avatar"), "Read the disposable fixture{Enter}");
      const approval = await screen.findByRole("region", { name: "Approval center" });
      await user.click(within(approval).getByRole("button", { name: "Allow once" }));
      await waitFor(() => expect(tauriHarness.permissionDecision).toHaveBeenCalledTimes(1));
      expect(within(screen.getByRole("region", { name: "Approval center" })).getByRole("button", { name: "Allow once" }).hasAttribute("disabled")).toBe(true);
      if (outcome === "failed") {
        await act(async () => delivery.reject(new Error("Host decision receipt unavailable")));
        expect(await screen.findByText(/decision.*not.*confirmed/i)).toBeTruthy();
        expect(screen.getByRole("region", { name: "Approval center" })).toBeTruthy();
        expect(screen.getByRole("button", { name: "Allow once" }).hasAttribute("disabled")).toBe(true);
        expect(screen.getByRole("button", { name: "Deny" }).hasAttribute("disabled")).toBe(true);
        expect(tauriHarness.permissionDecision).toHaveBeenCalledTimes(1);
      } else {
        await act(async () => delivery.resolve());
        await waitFor(() => expect(screen.queryByRole("region", { name: "Approval center" })).toBeNull());
      }
    } finally {
      delivery.resolve();
      reply.resolve("Fixture check finished.");
      await act(async () => { await reply.promise; });
      view.unmount();
    }
  });
  it.each([false, true])("warms installed speech once at startup with saved auto-response=%s", async (autoResponse) => {
    const preferences = deferred<{ autoResponse: boolean }>();
    speechHarness.readPreferences.mockReturnValueOnce(preferences.promise);
    const user = userEvent.setup();
    render(<DesktopApp />);

    await waitFor(() => expect(speechHarness.readPreferences).toHaveBeenCalledOnce());
    await act(async () => { preferences.resolve({ autoResponse }); });
    await screen.findByText("Avatar: Ready", { selector: "[role=status]" });
    await waitFor(() => expect(speechHarness.invoke).toHaveBeenCalledWith(
      "assistant_desktop_tts_prepare", { model: "pocket" },
    ));
    expect(speechHarness.invoke.mock.calls.some(([command]) => command === "assistant_desktop_tts_play")).toBe(false);

    await user.type(screen.getByRole("textbox", { name: "Message to Avatar" }), "speech on demand{Enter}");
    await screen.findByText("hermes reply: speech on demand");
    if (!autoResponse) {
      expect(speechHarness.invoke.mock.calls.some(([command]) => command === "assistant_desktop_tts_play")).toBe(false);
      await user.click(screen.getByRole("button", { name: "Read message aloud" }));
    }
    await waitFor(() => expect(speechHarness.invoke).toHaveBeenCalledWith("assistant_desktop_tts_play", {
      text: "hermes reply: speech on demand", model: "pocket", speed: 1, requestId: expect.any(String), automatic: autoResponse,
    }));
    expect(speechHarness.invoke.mock.calls.filter(([command]) => command === "assistant_desktop_tts_prepare")).toHaveLength(1);
  });

  it("plays every Pocket auto-read sentence in FIFO order through native completion", async () => {
    const saved = ["assistant.tts.model"].map(key => [key, localStorage.getItem(key)] as const);
    try {
      localStorage.setItem("assistant.tts.model", "pocket");
      speechHarness.readPreferences.mockResolvedValue({ autoResponse: true });
      const rest = deferred<void>();
      vi.spyOn(TauriHermesHarnessAdapter.prototype, "prompt").mockImplementation(async function* (sessionId, input) {
        yield { kind: "message", sessionId, requestId: input.requestId, role: "assistant", text: "First sentence. " };
        await rest.promise;
        yield { kind: "message", sessionId, requestId: input.requestId, role: "assistant", text: "Second sentence. Last sentence." };
        yield { kind: "complete", sessionId, requestId: input.requestId, text: "First sentence. Second sentence. Last sentence." };
      });
      const first = deferred<void>();
      const native = speechHarness.invoke.getMockImplementation()!;
      speechHarness.invoke.mockImplementation((command, args) => command === "assistant_desktop_tts_play" && args?.text === "First sentence."
        ? first.promise : native(command, args));
      const user = userEvent.setup();
      render(<DesktopApp />);
      await screen.findByText("Avatar: Ready", { selector: "[role=status]" });
      await user.type(screen.getByRole("textbox", { name: "Message to Avatar" }), "three sentences{Enter}");
      const played = () => speechHarness.invoke.mock.calls.filter(([command]) => command === "assistant_desktop_tts_play").map(([, args]) => args?.text);
      await waitFor(() => expect(played()).toEqual(["First sentence."]));
      await act(async () => { rest.resolve(); });
      await screen.findByText("First sentence. Second sentence. Last sentence.");
      expect(played()).toEqual(["First sentence."]);
      await act(async () => { first.resolve(); });
      await waitFor(() => expect(played()).toEqual(["First sentence.", "Second sentence.", "Last sentence."]));
      expect(speechHarness.invoke.mock.calls.filter(([command]) => command === "assistant_desktop_tts_play").every(([, args]) => args?.model === "pocket")).toBe(true);
      await user.click(await screen.findByRole("button", { name: "Read message aloud" }));
      await waitFor(() => expect(played()).toEqual(["First sentence.", "Second sentence.", "Last sentence.", "First sentence. Second sentence. Last sentence."]));
    } finally {
      for (const [key, value] of saved) {
        if (value === null) localStorage.removeItem(key); else localStorage.setItem(key, value);
      }
    }
  });

  it("cancels pending native speech playback after generation has warmed the runtime", async () => {
    const registration = deferred<() => void>();
    const release = vi.fn();
    speechHarness.readPreferences.mockResolvedValue({ autoResponse: true });
    speechHarness.listen.mockImplementation(async event => event === "assistant-tts-playing"
      ? registration.promise : () => undefined);
    const user = userEvent.setup();
    render(<DesktopApp />);

    await screen.findByText("Avatar: Ready", { selector: "[role=status]" });
    await user.type(screen.getByRole("textbox", { name: "Message to Avatar" }), "cancel speech{Enter}");
    await waitFor(() => expect(speechHarness.listen).toHaveBeenCalledWith("assistant-tts-playing"));
    await user.click(screen.getByRole("button", { name: "Stop speech playback" }));
    await act(async () => { registration.resolve(release); });

    expect(release).toHaveBeenCalledOnce();
    expect(speechHarness.invoke.mock.calls.filter(([command]) => command === "assistant_desktop_tts_prepare")).toEqual([["assistant_desktop_tts_prepare", { model: "pocket" }]]);
    expect(speechHarness.invoke.mock.calls.some(([command]) => command === "assistant_desktop_tts_play")).toBe(false);
    expect(screen.getByRole("button", { name: "Read message aloud" })).toBeTruthy();
  });

  it("speaks its own call, and an interruption cancels the rest of the reply without ending the call", async () => {
    let hear!: (pcm: string) => void;
    let floor = "play";
    const microphone = vi.spyOn(BrowserCallAudio.prototype, "start").mockImplementation(async (_id, audio) => { hear = audio; });
    const play = vi.spyOn(LocalTtsEngine.prototype, "playStreamed").mockImplementation(async function (this: LocalTtsEngine) {
      (this as unknown as { setState(state: unknown): void }).setState({ phase: "playing", message: "" });
      await new Promise((_resolve, reject) => { stopped = () => reject(new DOMException("", "AbortError")); });
    });
    let stopped = () => {};
    const stopPlayback = vi.spyOn(LocalTtsEngine.prototype, "stop").mockImplementation(async () => stopped());
    const heard = vi.spyOn(LocalTtsEngine.prototype, "heardFraction").mockReturnValue(0.5);
    const cancel = vi.spyOn(DesktopConversationWorkspaceController.prototype, "cancelRun");
    const original = tauriHarness.controlHermesGateway.getMockImplementation()!;
    const calls: Record<string, unknown>[] = [];
    tauriHarness.controlHermesGateway.mockImplementation(async (_method, params) => {
      calls.push(params);
      return { active: params.action !== "stop" && params.action !== "status", muted: false, speaker: true, floor: params.action === "audio" ? floor : "play" } as never;
    });
    const rest = deferred<void>();
    vi.spyOn(TauriHermesHarnessAdapter.prototype, "prompt").mockImplementation(async function* (sessionId, input) {
      yield { kind: "message", sessionId, requestId: input.requestId, role: "assistant", text: "One two three four. " };
      await rest.promise;
    });
    const user = userEvent.setup();
    render(<DesktopApp />);
    await screen.findByText("Avatar: Ready", { selector: "[role=status]" });
    try {
      tauriHarness.nativeEnvironment = true;
      await user.type(screen.getByRole("textbox", { name: "Message to Avatar" }), " ");
      await user.click(await screen.findByRole("button", { name: "Start call" }));
      await waitFor(() => expect(microphone).toHaveBeenCalledOnce());
      const start = calls.find(call => call.action === "start")!;
      expect(start).toEqual({ action: "start", model: expect.any(String), session_id: expect.any(String) });
      const sessionId = start.session_id as string;
      const emit = (type: string, payload = {}) => { for (const listener of [...tauriHarness.gatewayListeners]) listener({ type, sessionId, payload }); };
      act(() => emit("voice.transcript", { text: "Count for me" }));
      const playback = () => calls.filter(call => call.action === "playback").map(({ enabled, text, heard }) => [enabled, text ?? heard]);
      await waitFor(() => expect(playback()).toEqual([[true, "One two three four."]]));
      floor = "stop";
      act(() => { hear("AAAA"); emit("voice.barge_in"); });
      await waitFor(() => expect(playback()).toEqual([[true, "One two three four."], [false, "One two"]]));
      await waitFor(() => expect(cancel).toHaveBeenCalledOnce());
      expect(calls.some(call => call.action === "stop")).toBe(false);
      await user.click(screen.getAllByRole("button", { name: /Hang up/ })[0]!);
      await waitFor(() => expect(calls.at(-1)).toEqual({ action: "stop", session_id: sessionId }));
    } finally {
      rest.resolve();
      tauriHarness.nativeEnvironment = false;
      tauriHarness.controlHermesGateway.mockImplementation(original);
      for (const spy of [microphone, play, stopPlayback, heard, cancel]) spy.mockRestore();
    }
  });

  it("a manual read-aloud of an earlier reply stops a queued automatic reply and never plays its held clauses", async () => {
    speechHarness.readPreferences.mockResolvedValue({ autoResponse: true });
    const held = deferred<void>();
    const native = speechHarness.invoke.getMockImplementation()!;
    speechHarness.invoke.mockImplementation((command, args) => command === "assistant_desktop_tts_play" && args?.text === "hermes reply: Alpha."
      ? held.promise : native(command, args));
    const played = () => speechHarness.invoke.mock.calls.filter(([command]) => command === "assistant_desktop_tts_play").map(([, args]) => args?.text);
    const user = userEvent.setup();
    render(<DesktopApp />);
    await screen.findByText("Avatar: Ready", { selector: "[role=status]" });
    await user.type(screen.getByRole("textbox", { name: "Message to Avatar" }), "earlier{Enter}");
    await waitFor(() => expect(played()).toEqual(["hermes reply: earlier"]));
    await user.type(screen.getByRole("textbox", { name: "Message to Avatar" }), "Alpha. Beta. Gamma.{Enter}");
    await waitFor(() => expect(played()).toEqual(["hermes reply: earlier", "hermes reply: Alpha."]));
    await user.click(screen.getAllByRole("button", { name: "Read message aloud" })[0]!);
    await waitFor(() => expect(played().at(-1)).toBe("hermes reply: earlier"));
    held.resolve();
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(played()).toEqual(["hermes reply: earlier", "hermes reply: Alpha.", "hermes reply: earlier"]);
  });

  it("releases the workspace voice call when the native call reports a terminal state", async () => {
    const release = vi.spyOn(ConversationWorkspaceHostProtocol.prototype, "releaseVoiceCall");
    try {
      render(<DesktopApp />);
      await screen.findByText("Avatar: Ready", { selector: "[role=status]" });
      await waitFor(() => expect(tauriHarness.gatewayListeners.length).toBeGreaterThan(0));
      act(() => {
        for (const listener of [...tauriHarness.gatewayListeners]) listener({ type: "voice.status", sessionId: "call-9", payload: { state: "idle" } });
      });
      expect(release).toHaveBeenCalledWith("call-9");
    } finally {
      release.mockRestore();
    }
  });

  it("binds and removes a live presentation extension without restarting the host", async () => {
    const initialize = vi.spyOn(ConversationHostService.prototype, "initialize");
    const dispose = vi.spyOn(ConversationHostService.prototype, "dispose");
    try {
      let live: AssistantPresentation | undefined;
      const extension = vi.fn((presentation: AssistantPresentation) => {
        live = presentation;
        return <aside aria-label="Live avatar">Contract {presentation.getSnapshot().contractVersion}</aside>;
      });
      const view = render(<DesktopApp renderPresentation={extension} />);
      expect(await screen.findByLabelText("Live avatar")).toBeTruthy();
      expect(live?.getSnapshot().contractVersion).toBe(1);
      expect(initialize).toHaveBeenCalledTimes(1);
      expect(dispose).not.toHaveBeenCalled();
      const instances = [...meshHarness.instances];
      const stopCounts = instances.map((instance) => instance.stopCalls);
      const harnessStops = tauriHarness.harnessStop.mock.calls.length;
      view.rerender(<DesktopApp />);
      expect(screen.queryByLabelText("Live avatar")).toBeNull();
      expect(meshHarness.instances).toEqual(instances);
      expect(instances.map((instance) => instance.stopCalls)).toEqual(stopCounts);
      expect(tauriHarness.harnessStop).toHaveBeenCalledTimes(harnessStops);
      expect(initialize).toHaveBeenCalledTimes(1);
      expect(dispose).not.toHaveBeenCalled();
      expect(await screen.findByRole("region", { name: "Avatar chat" })).toBeTruthy();
      view.unmount();
      await waitFor(() => expect(dispose).toHaveBeenCalledTimes(1));
    } finally {
      initialize.mockRestore();
      dispose.mockRestore();
    }
  });

  it("opens the existing shell from presentation navigation without restarting the owner or granting permission", async () => {
    const initialize = vi.spyOn(ConversationHostService.prototype, "initialize");
    const decide = vi.spyOn(DesktopConversationWorkspaceController.prototype, "decideApproval");
    try {
      let context: DesktopPresentationContext | undefined;
      let presentation: AssistantPresentation | undefined;
      const view = render(<DesktopApp renderPresentation={(value, controls) => {
        presentation = value; context = controls;
        return <aside aria-label="Navigable avatar" />;
      }} />);
      await screen.findByLabelText("Navigable avatar");
      await waitFor(() => expect(presentation?.getSnapshot().promptReadiness).toEqual({ state: "ready" }));
      const ownerInstances = [...meshHarness.instances];
      const shell = view.container.querySelector('[data-assistant-shell-open]');
      expect(shell?.getAttribute("data-assistant-shell-open")).toBe("false");
      expect(context?.shellOpen).toBe(false);
      expect((shell as HTMLElement).style.display).toBe("contents");
      act(() => context!.navigation.openApproval());
      expect(shell?.getAttribute("data-assistant-shell-open")).toBe("true");
      expect(context?.shellOpen).toBe(true);
      act(() => context!.navigation.closeShell());
      expect(shell?.getAttribute("data-assistant-shell-open")).toBe("false");
      act(() => context!.navigation.openChat());
      expect(shell?.getAttribute("data-assistant-shell-open")).toBe("true");
      expect(meshHarness.instances).toEqual(ownerInstances);
      expect(initialize).toHaveBeenCalledTimes(1);
      expect(decide).not.toHaveBeenCalled();
      const disposedFacade = presentation!;
      view.unmount();
      expect(disposedFacade.getSnapshot().promptReadiness).toEqual({ state: "unknown" });
    } finally { initialize.mockRestore(); decide.mockRestore(); }
  });

  it("uses existing runtimes without invoking the managed Hermes updater", async () => {
    render(<DesktopApp runtimePreparation="existing_only" />);
    expect(await screen.findByText("Avatar: Ready", { selector: "[role=status]" })).toBeTruthy();
    expect(tauriHarness.getHermesStatus).toHaveBeenCalled();
    expect(tauriHarness.getOllamaStatus).toHaveBeenCalled();
    expect(tauriHarness.autoUpdateHermes).not.toHaveBeenCalled();
    expect(tauriHarness.installHermes).not.toHaveBeenCalled();
    expect(tauriHarness.installOllama).not.toHaveBeenCalled();
    expect(tauriHarness.pullOllamaModel).not.toHaveBeenCalled();
  });

  it("keeps missing model and Hermes runtimes read-only in an existing-only build", async () => {
    tauriHarness.getOllamaStatus.mockResolvedValue({ installed: false, serverReachable: false, models: [], recommendedModel: "qwen3.5:2b", selectedModel: "qwen3.5:2b", status: "missing" });
    tauriHarness.getHermesStatus.mockResolvedValue({ installed: false, version: "0.19.0", python: "3.13", status: "missing", missingSetup: [], home: "/tmp/hermes", message: "Hermes missing" });
    render(<DesktopApp runtimePreparation="existing_only" />);
    await screen.findByText("Avatar: Set up", { selector: "[role=status]" });
    expect(screen.queryByRole("button", { name: /Prepare|Install|Set up/u })).toBeNull();
    const input = screen.getByRole("textbox", { name: "Message to Avatar" }) as HTMLTextAreaElement;
    expect(input.disabled).toBe(true);
    expect(input.placeholder).toBe("Starting Avatar… Saved messages are read-only");
    expect(tauriHarness.chatWithHermes).not.toHaveBeenCalled();
    expect(tauriHarness.autoUpdateHermes).not.toHaveBeenCalled();
    expect(tauriHarness.installHermes).not.toHaveBeenCalled();
    expect(tauriHarness.installOllama).not.toHaveBeenCalled();
    expect(tauriHarness.pullOllamaModel).not.toHaveBeenCalled();
  });

  it("opens the local companion without an account or a device connection", async () => {
    const facades: AssistantPresentation[] = [];
    const observer = (value: AssistantPresentation | null) => { if (value) facades.push(value); };
    render(<DesktopApp authSession={null} onPersonaPresentation={observer} runtimePreparation="existing_only" />);
    await waitFor(() => expect(facades).toHaveLength(1));
    expect(meshHarness.instances).toHaveLength(0);
    await waitFor(() => expect(facades[0]!.getSnapshot().promptReadiness?.state).toBe("ready"));
    expect(facades[0]!.getSnapshot().workspace.activeConversationId).toBeTruthy();
    expect(tauriHarness.installHermes).not.toHaveBeenCalled();
    expect(tauriHarness.autoUpdateHermes).not.toHaveBeenCalled();
  });

  it("exposes one persona observer per actual assembly, preserves worker selection, and retires replaced owners", async () => {
    const session = (id: string): AssistantOpenRtcSession => ({ account: { uid: id, email: null, displayName: null }, principalId: id, auth: { getAssertion: async () => "fixture" } });
    let controller: DesktopConversationWorkspaceController | undefined;
    const original = DesktopConversationWorkspaceController.prototype.ensureAssistantConversation;
    const ensure = vi.spyOn(DesktopConversationWorkspaceController.prototype, "ensureAssistantConversation").mockImplementation(function(options) {
      controller = this;
      return original.call(this, options);
    });
    const facades: AssistantPresentation[] = [];
    const observer = vi.fn((value: AssistantPresentation | null, _context: DesktopPresentationContext) => { if (value) facades.push(value); });
    const initialize = vi.spyOn(ConversationHostService.prototype, "initialize");
    initialize.mockClear();
    const view = render(<DesktopApp authSession={session("persona-owner-a")} onPersonaPresentation={observer} runtimePreparation="existing_only" />);
    try {
      await waitFor(() => expect(facades).toHaveLength(1));
      const first = facades[0]!;
      await waitFor(() => expect(first.getSnapshot().promptReadiness?.state).toBe("ready"));
      const initialInitializeCount = initialize.mock.calls.length;
      const services = initialize.mock.contexts as ConversationHostService[];
      const persona = first.getSnapshot().workspace.activeConversationId;
      let worker = "";
      await act(async () => {
        worker = crypto.randomUUID();
        workspaceHarness.log!.open(worker, "Selected worker");
        await controller!.refresh();
        await controller!.selectConversation(worker);
      });
      expect(controller!.getSnapshot().activeConversationId).toBe(worker);
      expect(first.getSnapshot().workspace.activeConversationId).toBe(persona);
      expect(facades).toHaveLength(1);
      expect(initialize.mock.calls).toHaveLength(initialInitializeCount);
      view.rerender(<DesktopApp authSession={session("persona-owner-b")} onPersonaPresentation={observer} runtimePreparation="existing_only" />);
      await waitFor(() => expect(facades).toHaveLength(2));
      const second = facades[1]!;
      await waitFor(() => expect(second.getSnapshot().promptReadiness?.state).toBe("ready"));
      expect(first.getSnapshot().promptReadiness).toEqual({ state: "unknown" });
      expect(initialize.mock.calls.length).toBeGreaterThan(initialInitializeCount);
      expect(tauriHarness.autoUpdateHermes).not.toHaveBeenCalled();
      expect(tauriHarness.installHermes).not.toHaveBeenCalled();
      expect(tauriHarness.pullOllamaModel).not.toHaveBeenCalled();
      view.unmount();
      expect(second.getSnapshot().promptReadiness).toEqual({ state: "unknown" });
      expect(observer.mock.calls.at(-1)?.[0]).toBeNull();
    } finally { view.unmount(); ensure.mockRestore(); initialize.mockRestore(); }
  });

  it("waits for a retired deferred bootstrap to dispose before replacement initialization", async () => {
    const session = (id: string): AssistantOpenRtcSession => ({ account: { uid: id, email: null, displayName: null }, principalId: id, auth: { getAssertion: async () => "fixture" } });
    const bootstrap = deferred<void>();
    const retirement = deferred<void>();
    const events: string[] = [];
    const originalInitialize = ConversationHostService.prototype.initialize;
    const originalDispose = ConversationHostService.prototype.dispose;
    let firstService: ConversationHostService | undefined;
    const initialize = vi.spyOn(ConversationHostService.prototype, "initialize").mockImplementation(async function() {
      if (!firstService) { firstService = this; events.push("old-init"); await bootstrap.promise; }
      else { events.push("new-init"); }
      await originalInitialize.call(this);
    });
    const dispose = vi.spyOn(ConversationHostService.prototype, "dispose").mockImplementation(async function() {
      if (this === firstService) { events.push("old-dispose-start"); await retirement.promise; }
      await originalDispose.call(this);
      if (this === firstService) events.push("old-dispose-end");
    });
    const observed: AssistantPresentation[] = [];
    const observer = (value: AssistantPresentation | null) => { if (value) observed.push(value); };
    const view = render(<DesktopApp authSession={session("deferred-owner-a")} onPersonaPresentation={observer} runtimePreparation="existing_only" />);
    try {
      await waitFor(() => expect(events).toContain("old-init"));
      view.rerender(<DesktopApp authSession={session("deferred-owner-b")} onPersonaPresentation={observer} runtimePreparation="existing_only" />);
      expect(events).not.toContain("new-init");
      await act(async () => { bootstrap.resolve(); });
      await waitFor(() => expect(events).toContain("old-dispose-start"));
      expect(events).not.toContain("new-init");
      expect(observed).toHaveLength(0);
      await act(async () => { retirement.resolve(); });
      await waitFor(() => expect(observed).toHaveLength(1));
      expect(events.indexOf("old-dispose-end")).toBeLessThan(events.indexOf("new-init"));
      await waitFor(() => expect(observed[0]!.getSnapshot().promptReadiness?.state).toBe("ready"));
    } finally {
      bootstrap.resolve(); retirement.resolve(); view.unmount();
      await act(async () => {});
      initialize.mockRestore(); dispose.mockRestore();
    }
  });

  it("retires an old facade when the authenticated host assembly is replaced", async () => {
    const session = (id: string): AssistantOpenRtcSession => ({ account: { uid: id, email: null, displayName: null }, principalId: id, auth: { getAssertion: async () => "fixture" } });
    let current: AssistantPresentation | undefined;
    const extension = (value: AssistantPresentation) => { current = value; return <aside aria-label="Replacement avatar" />; };
    const view = render(<DesktopApp authSession={session("owner-a")} renderPresentation={extension} runtimePreparation="existing_only" />);
    await screen.findByLabelText("Replacement avatar");
    await waitFor(() => expect(current?.getSnapshot().promptReadiness?.state).toBe("ready"));
    const retired = current!;
    view.rerender(<DesktopApp authSession={session("owner-b")} renderPresentation={extension} runtimePreparation="existing_only" />);
    await waitFor(() => expect(current).not.toBe(retired));
    await waitFor(() => expect(current?.getSnapshot().promptReadiness?.state).toBe("ready"));
    expect(retired.getSnapshot().promptReadiness).toEqual({ state: "unknown" });
    view.unmount();
  });

  it("blocks missing Hermes installation even when the selected existing model is ready", async () => {
    tauriHarness.getHermesStatus.mockResolvedValue({ installed: false, version: "0.19.0", python: "3.13", status: "missing", missingSetup: [], home: "/tmp/hermes", message: "Hermes missing" });
    render(<DesktopApp runtimePreparation="existing_only" />);
    await screen.findByText("Avatar: Set up", { selector: "[role=status]" });
    expect(screen.queryByRole("button", { name: /Prepare|Install|Set up/u })).toBeNull();
    const input = screen.getByRole("textbox", { name: "Message to Avatar" }) as HTMLTextAreaElement;
    expect(input.disabled).toBe(true);
    expect(input.placeholder).toBe("Starting Avatar… Saved messages are read-only");
    expect(tauriHarness.chatWithHermes).not.toHaveBeenCalled();
    expect(tauriHarness.autoUpdateHermes).not.toHaveBeenCalled(); expect(tauriHarness.installHermes).not.toHaveBeenCalled(); expect(tauriHarness.installOllama).not.toHaveBeenCalled(); expect(tauriHarness.pullOllamaModel).not.toHaveBeenCalled();
  });

  it("keeps an installed Hermes available while the update check is pending", async () => {
    vi.useFakeTimers();
    const update = deferred<null>();
    try {
      tauriHarness.autoUpdateHermes.mockReturnValue(update.promise);
      render(<DesktopApp />);

      await act(async () => vi.advanceTimersByTimeAsync(0));
      expect(screen.getByText("Avatar: Ready", { selector: "[role=status]" })).toBeTruthy();
      expect(tauriHarness.autoUpdateHermes).not.toHaveBeenCalled();

      await act(async () => vi.advanceTimersByTimeAsync(5_000));
      expect(tauriHarness.autoUpdateHermes).toHaveBeenCalledOnce();
      expect(screen.getByText("Avatar: Ready", { selector: "[role=status]" })).toBeTruthy();
      const statusReads = tauriHarness.getHermesStatus.mock.calls.length;
      await act(async () => update.resolve(null));
      expect(tauriHarness.getHermesStatus.mock.calls.length).toBeGreaterThan(statusReads);
    } finally {
      update.resolve(null);
      vi.useRealTimers();
    }
  });

  it("keeps an installed Hermes usable when the release service is unavailable", async () => {
    vi.useFakeTimers();
    try {
      tauriHarness.autoUpdateHermes.mockRejectedValue(new Error("Release service unavailable"));
      render(<DesktopApp />);

      await act(async () => vi.advanceTimersByTimeAsync(5_000));
      expect(tauriHarness.autoUpdateHermes).toHaveBeenCalledOnce();
      expect(screen.getByText("Avatar: Ready", { selector: "[role=status]" })).toBeTruthy();
      expect(screen.getByRole("region", { name: "Avatar chat" })).toBeTruthy();
      expect(screen.getByRole("textbox", { name: "Message to Avatar" })).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });



  it("shows installed cloning voices in native settings without the installation rollout flag", async () => {
    tauriHarness.nativeEnvironment = true;
    vi.stubEnv("VITE_ASSISTANT_MANAGED_SETUP_VERSION", "0");
    try {
      const user = userEvent.setup(); render(<DesktopApp />);
      await user.click(await screen.findByRole("button", { name: "Settings", exact: true }));
      await user.click(await screen.findByRole("button", { name: /^Voice\b/u }));
      await screen.findByText("Voice ready.");
      expect(screen.getByText("Choose reference audio")).toBeTruthy();
      await user.click(screen.getByRole("combobox", { name: "Speech engine" }));
      expect(await screen.findByRole("option", { name: /OmniVoice/ })).toBeTruthy();
      expect(screen.getByRole("option", { name: /Pocket TTS/ })).toBeTruthy();
    } finally { vi.unstubAllEnvs(); }
  });

  it("keeps Hermes administration out of conversational preferences", async () => {
    const user = userEvent.setup(); render(<DesktopApp />);
    await user.click(await screen.findByRole("button", { name: "Settings", exact: true }));
    await user.click(await screen.findByRole("button", { name: /^Voice\b/u }));
    expect(screen.getByRole("switch", { name: "Read replies aloud" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Diagnostics" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Local LLM/u })).toBeNull();
    expect(screen.queryByRole("button", { name: "Tasks", exact: true })).toBeNull();
  });

  it("does not emit mesh-started after unmounting while startup is pending", async () => {
    const startup = deferred<void>();
    meshHarness.nextStartPromise = startup.promise;
    const { unmount } = render(<DesktopApp />);

    await screen.findByText("Avatar: Ready", { selector: "[role=status]" });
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

  it("keeps local Hermes ready when device sync cannot start", async () => {
    const startup = deferred<void>();
    meshHarness.nextStartPromise = startup.promise;
    const user = userEvent.setup();
    render(<DesktopApp />);

    await screen.findByText("Avatar: Ready", { selector: "[role=status]" });
    // The chat carries no devices pill; a failed start surfaces later as a toast and in Settings.
    await act(async () => {
      startup.reject(new Error("mesh unavailable"));
      await startup.promise.catch(() => undefined);
    });
    expect(screen.queryByText("Agent host offline")).toBeNull();

    const input = screen.getByPlaceholderText("Message Avatar");
    await user.type(input, "local hello{Enter}");
    await waitFor(() => expect(tauriHarness.chatWithHermes).toHaveBeenCalledWith("local hello"));
  });

  it("stops the mesh host and unsubscribes the external store on unmount", async () => {
    const { unmount } = render(<DesktopApp />);

    await screen.findByText("Avatar: Ready", { selector: "[role=status]" });
    const mesh = meshHarness.instances[0];
    expect(mesh).toBeDefined();
    expect(mesh.startCalls).toBe(1);
    expect(mesh.stopCalls).toBe(0);
    expect(mesh.listenerActive).toBe(true);

    unmount();

    expect(mesh.stopCalls).toBe(1);
    expect(mesh.listenerActive).toBe(false);
  });

  it("starts a replacement mesh host only after the previous host has closed its OpenRTC avenue", async () => {
    const firstStop = deferred<void>();
    const first = render(<DesktopApp />);
    await screen.findByText("Avatar: Ready", { selector: "[role=status]" });
    const previous = meshHarness.instances[0];
    meshHarness.nextStopPromise = firstStop.promise;
    first.unmount();
    expect(previous.stopCalls).toBe(1);

    meshHarness.nextStopPromise = null;
    render(<DesktopApp />);
    await screen.findByText("Avatar: Ready", { selector: "[role=status]" });
    const replacement = meshHarness.instances.at(-1)!;
    expect(replacement).not.toBe(previous);
    await act(async () => { await Promise.resolve(); });
    expect(replacement.startCalls).toBe(0);

    await act(async () => { firstStop.resolve(); await firstStop.promise; });
    await waitFor(() => expect(replacement.startCalls).toBe(1));
  });

  it("refreshes native host capabilities without restarting the OpenRTC device capability", async () => {
    tauriHarness.nativeEnvironment = true;
    const capabilities = {
      version: 1, os: "win32", cpu: "Ryzen", cpuThreads: 24, ramGiB: 64, gpu: "RTX 4090",
      vramClass: "24plus", power: "ac", alwaysOn: true, localModelReady: true, hermesReady: false,
    };
    const baseInvoke = speechHarness.invoke.getMockImplementation();
    speechHarness.invoke.mockImplementation(async (command, args) => {
      if (command === "assistant_desktop_device_capabilities") return { ...capabilities };
      return baseInvoke?.(command, args);
    });
    render(<DesktopApp />);

    await waitFor(() => expect(meshHarness.capabilityAnnouncements.length).toBeGreaterThan(0));
    await waitFor(() => expect(meshHarness.instances[0]?.startCalls).toBe(1));
    expect(meshHarness.instances).toHaveLength(1);
    expect(meshHarness.instances[0].stopCalls).toBe(0);
  });

  it("opens only the canonical Assistant thread and preserves it through preferences", async () => {
    const bootstrap = deferred<void>();
    const originalInitialize = ConversationHostService.prototype.initialize;
    const initialize = vi.spyOn(ConversationHostService.prototype, "initialize").mockImplementation(async function() { await bootstrap.promise; await originalInitialize.call(this); });
    let presentation: AssistantPresentation | undefined;
    const user = userEvent.setup();
    const view = render(<DesktopApp onPersonaPresentation={value => { if (value) presentation = value; }} />);
    try {
      expect(screen.queryByRole("tab", { name: "Chats", exact: true })).toBeNull();
      expect(screen.queryByLabelText("Workspace navigation")).toBeNull();
      expect(await screen.findByPlaceholderText("Opening Avatar…")).toBeTruthy();
      expect(screen.queryByText("Avatar: Ready", { selector: "[role=status]" })).toBeNull();
      expect(screen.getByText("Avatar: Starting", { selector: "[role=status]" })).toBeTruthy();
      await act(async () => { bootstrap.resolve(); });
      await waitFor(() => expect(presentation?.getSnapshot().promptReadiness?.state).toBe("ready"));
      const snapshot = presentation!.getSnapshot().workspace;
      const id = snapshot.activeConversationId!;
      expect(snapshot.conversations.find(row => row.conversationId === id)?.conversationMode).toBe("assistant");
      expect(screen.queryByRole("tablist", { name: "Open chats" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Choose local model" })).toBeNull();
      await user.type(screen.getByRole("textbox", { name: "Message to Avatar" }), "remember this draft");
      await user.click(screen.getByRole("button", { name: "Settings", exact: true }));
      expect(await screen.findByRole("main", { name: "Settings" })).toBeTruthy();
      expect(screen.queryByText("Hermes profiles")).toBeNull();
      expect(screen.queryByRole("button", { name: "Profiles", exact: true })).toBeNull();
      await user.click(screen.getByRole("button", { name: "Back to chat" }));
      await waitFor(() => expect((screen.getByRole("textbox", { name: "Message to Avatar" }) as HTMLTextAreaElement).value).toBe("remember this draft"));
      expect(presentation!.getSnapshot().workspace.activeConversationId).toBe(id);
      expect(presentation!.getSnapshot().workspace.conversations.filter(row => row.conversationMode === "assistant")).toHaveLength(1);
    } finally { bootstrap.resolve(); view.unmount(); initialize.mockRestore(); }
  });

  it("keeps one mesh host and subscription while typing through desktop updates", async () => {
    const user = userEvent.setup();
    render(<DesktopApp />);

    await screen.findByText("Avatar: Ready", { selector: "[role=status]" });
    await waitFor(() => expect((screen.getByRole("textbox", { name: "Message to Avatar" }) as HTMLTextAreaElement).disabled).toBe(false));
    const input = screen.getByPlaceholderText("Message Avatar") as HTMLTextAreaElement;
    const mesh = meshHarness.instances[0];
    expect(mesh).toBeDefined();
    expect(meshHarness.instances).toHaveLength(1);
    expect(mesh.startCalls).toBe(1);
    expect(mesh.subscribeCalls).toBe(1);
    expect(mesh.listenerActive).toBe(true);

    await user.click(input);
    await user.type(input, "stable desktop");
    act(() => {
      mesh.emit();
      mesh.emit();
    });
    await user.type(input, " still stable");

    expect(meshHarness.instances).toHaveLength(1);
    expect(mesh.startCalls).toBe(1);
    expect(mesh.subscribeCalls).toBe(1);
    expect(mesh.listenerActive).toBe(true);
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe("stable desktop still stable");
  });

  it("keeps composer focus through redundant mesh snapshots and sends through native chat", async () => {
    const user = userEvent.setup();
    render(<DesktopApp />);

    await screen.findByText("Avatar: Ready", { selector: "[role=status]" });
    await waitFor(() => expect((screen.getByRole("textbox", { name: "Message to Avatar" }) as HTMLTextAreaElement).disabled).toBe(false));
    const input = screen.getByPlaceholderText("Message Avatar") as HTMLTextAreaElement;
    await user.click(input);
    await user.type(input, "draft prompt");

    const mesh = meshHarness.instances[0];
    expect(mesh).toBeDefined();
    act(() => {
      mesh.emit();
      mesh.emit();
    });

    expect(document.activeElement).toBe(input);
    expect(input.value).toBe("draft prompt");

    await user.keyboard("{Enter}");

    await waitFor(() => {
      expect(tauriHarness.chatWithHermes).toHaveBeenCalledWith("draft prompt");
    });
    expect((await screen.findAllByText("hermes reply: draft prompt")).length)
      .toBeGreaterThanOrEqual(1);
  });

  it("keeps the composer usable while a desktop chat response is pending", async () => {
    const reply = deferred<string>();
    tauriHarness.chatWithHermes.mockReturnValueOnce(reply.promise);
    const user = userEvent.setup();
    render(<DesktopApp />);

    await screen.findByText("Avatar: Ready", { selector: "[role=status]" });
    await waitFor(() => expect((screen.getByRole("textbox", { name: "Message to Avatar" }) as HTMLTextAreaElement).disabled).toBe(false));
    let input = screen.getByPlaceholderText("Message Avatar") as HTMLTextAreaElement;
    await user.click(input);
    await user.type(input, "slow prompt");
    await user.keyboard("{Enter}");

    await waitFor(() => {
      expect(tauriHarness.chatWithHermes).toHaveBeenCalledWith("slow prompt");
    });
    input = screen.getByPlaceholderText("Message Avatar") as HTMLTextAreaElement;
    expect(input.value).toBe("");
    expect(document.activeElement).toBe(input);
    expect((await screen.findAllByText("slow prompt")).length).toBeGreaterThanOrEqual(1);
    await screen.findByRole("button", { name: "Stop response" });
    expect(screen.queryByText(/Avatar is working/)).toBeNull();

    await user.type(input, "next draft");
    expect(input.value).toBe("next draft");
    expect(screen.queryByText("slow reply")).toBeNull();

    reply.resolve("slow reply");
    expect((await screen.findAllByText("slow reply")).length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByText(/Avatar is working/)).toBeNull();
    expect(document.activeElement).toBe(input);
  });

  it("hides runtime failures from the transcript behind one assistant status", async () => {
    tauriHarness.getOllamaStatus.mockRejectedValueOnce(new Error("ollama daemon unavailable"));
    render(<DesktopApp />);

    await screen.findByText("Avatar: Needs attention", { selector: "[role=status]" });
    expect(screen.queryByText("Ollama status check failed: ollama daemon unavailable")).toBeNull();
  });

  it.each([true, false])("reports cloud model readiness without Ollama (configured=%s)", async configured => {
    tauriHarness.cloudConfigured = configured;
    tauriHarness.getOllamaStatus.mockResolvedValue({
      installed: false,
      serverReachable: false,
      models: [],
      recommendedModel: "qwen3.5:2b",
      selectedModel: "qwen3.5:2b",
      status: "missing",
    });
    render(<DesktopApp />);

    if (!configured) await screen.findByText(/choose an available model in Settings/i);
    await screen.findByText(configured ? "Avatar: Ready" : "Avatar: Set up", { selector: "[role=status]" });
    expect(screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message to Avatar" }).disabled).toBe(!configured);
  });

  it("keeps first-open drafts local until the selected model is ready", async () => {
    tauriHarness.getOllamaStatus.mockResolvedValue({
      installed: false,
      serverReachable: false,
      models: [],
      recommendedModel: "qwen3.5:2b",
      selectedModel: "qwen3.5:2b",
      status: "missing",
    });
    const user = userEvent.setup();
    render(<DesktopApp />);

    await screen.findByText("Avatar: Set up", { selector: "[role=status]" });
    const input = screen.getByPlaceholderText("Starting Avatar… Saved messages are read-only") as HTMLTextAreaElement;
    await user.click(input);
    await user.type(input, "draft before install");
    await user.keyboard("{Enter}");

    expect(tauriHarness.chatWithOllama).not.toHaveBeenCalled();
    expect(input.disabled).toBe(true);
    expect(input.value).toBe("");
  });


  it("starts one E2E installation in StrictMode and waits before pulling the model", async () => {
    meshHarness.e2eEnabled = true;
    const install = deferred<boolean>();
    tauriHarness.getOllamaStatus.mockResolvedValue({
      installed: false,
      serverReachable: false,
      models: [],
      recommendedModel: "qwen3.5:2b",
      selectedModel: "qwen3.5:2b",
      status: "missing",
    });
    tauriHarness.installOllama.mockReturnValue(install.promise);
    render(<StrictMode><DesktopApp /></StrictMode>);

    await waitFor(() => expect(tauriHarness.installOllama).toHaveBeenCalledTimes(1));
    expect(tauriHarness.getOllamaStatus).toHaveBeenCalled();
    expect(tauriHarness.pullOllamaModel).not.toHaveBeenCalled();

    await act(async () => { install.resolve(true); });
    await waitFor(() => expect(tauriHarness.pullOllamaModel).toHaveBeenCalledTimes(1));
    expect(tauriHarness.pullOllamaModel).toHaveBeenCalledWith("qwen3.5:2b");
  });

  it("reports E2E preparation stages while installer commands are running", async () => {
    meshHarness.e2eEnabled = true;
    const install = deferred<boolean>();
    tauriHarness.getOllamaStatus.mockResolvedValue({
      installed: false,
      serverReachable: false,
      models: [],
      recommendedModel: "qwen3.5:2b",
      selectedModel: "qwen3.5:2b",
      status: "missing",
    });
    tauriHarness.installOllama.mockReturnValue(install.promise);
    render(<DesktopApp />);

    await waitFor(() => expect(tauriHarness.installOllama).toHaveBeenCalledOnce());
    expect(tauriHarness.pullOllamaModel).not.toHaveBeenCalled();
    expect(meshHarness.e2eEvents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "ollama-setup-log",
          detail: expect.objectContaining({
            text: "Preparing qwen3.5:2b. Checking Ollama and local model inventory.",
          }),
        }),
        expect.objectContaining({
          kind: "ollama-setup-log",
          detail: expect.objectContaining({
            level: "info",
            text: "Installing Ollama with the native platform installer. This can take a few minutes.",
            selectedModel: "qwen3.5:2b",
          }),
        }),
      ]),
    );

    await act(async () => { install.resolve(true); });

    await waitFor(() => expect(tauriHarness.pullOllamaModel).toHaveBeenCalledWith("qwen3.5:2b"));
    expect(meshHarness.e2eEvents).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "ollama-setup-log", detail: expect.objectContaining({ text: "Ollama install command completed." }) }),
      expect.objectContaining({ kind: "ollama-setup-log", detail: expect.objectContaining({ text: "Pulling qwen3.5:2b through Ollama. Large models may take several minutes." }) }),
    ]));
  });

  it("reports native Ollama pull percentages to E2E diagnostics", async () => {
    meshHarness.e2eEnabled = true;
    const pull = deferred<boolean>();
    tauriHarness.getOllamaStatus.mockResolvedValue({
      installed: true,
      serverReachable: true,
      models: [],
      recommendedModel: "qwen3.5:2b",
      selectedModel: "qwen3.5:2b",
      status: "available",
    });
    tauriHarness.pullOllamaModel.mockReturnValue(pull.promise);
    render(<DesktopApp />);
    await waitFor(() => expect(tauriHarness.pullOllamaModel).toHaveBeenCalledWith("qwen3.5:2b"));
    // The setup hook and the E2E reporter each subscribe; every subscriber sees the event.
    await waitFor(() => expect(tauriHarness.progressListeners.length).toBeGreaterThan(0));

    act(() => {
      for (const listener of tauriHarness.progressListeners) listener({
        model: "qwen3.5:2b",
        status: "pulling manifest",
        completed: 536_870_912,
        total: 1_073_741_824,
      });
    });

    expect(meshHarness.e2eEvents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "ollama-setup-log",
          detail: expect.objectContaining({
            text: "Ollama pull pulling manifest: 50% (512.0 MB / 1.0 GB)",
            completed: 536_870_912,
            total: 1_073_741_824,
          }),
        }),
      ]),
    );

    await act(async () => { pull.resolve(true); });
    await waitFor(() => expect(meshHarness.e2eEvents).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "ollama-pull-ok", detail: expect.objectContaining({ selectedModel: "qwen3.5:2b" }) }),
    ])));
  });

  it("reports E2E installer failures as installer-stage errors without starting a model pull", async () => {
    meshHarness.e2eEnabled = true;
    tauriHarness.getOllamaStatus.mockResolvedValue({
      installed: false,
      serverReachable: false,
      models: [],
      recommendedModel: "qwen3.5:2b",
      selectedModel: "qwen3.5:2b",
      status: "missing",
    });
    tauriHarness.installOllama.mockRejectedValue(new Error("brew timed out"));
    render(<DesktopApp />);
    await waitFor(() => expect(meshHarness.e2eEvents).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "ollama-setup-log", detail: expect.objectContaining({ text: "Ollama install failed: brew timed out" }) }),
    ])));
    expect(meshHarness.e2eEvents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "ollama-install-error",
          detail: expect.objectContaining({
            stage: "install",
            message: "brew timed out",
          }),
        }),
      ]),
    );
    expect(tauriHarness.pullOllamaModel).not.toHaveBeenCalled();
  });





  it("restores Hermes-owned wake capture into the existing Assistant thread", async () => {
    // A named profile that cannot own this process's microphone must not
    // block restoration of the explicitly supported profile listed after it.
    tauriHarness.harnessProfiles = [{ profileId: "coder", supportsWake: false }, { profileId: "default", supportsWake: true }];
    tauriHarness.probeHermesGateway.mockImplementation(async (method: string) => method === "wake.status"
      ? { enabled: true, available: true, capture: "local", local_input_available: true }
      : { enabled: true, available: true });
    render(<DesktopApp />);

    await waitFor(() => expect(tauriHarness.controlHermesGateway).toHaveBeenCalledWith(
      "wake.start",
      { surface: "gui", persist: false, client_capture: false, profile: "default" },
    ));
    expect(tauriHarness.probeHermesGateway.mock.calls.some(([, params]) => params.profile === "coder")).toBe(false);
    await act(async () => {
      tauriHarness.gatewayListeners.forEach((listener) => listener({
        type: "wake.detected", payload: { start_new_session: true },
      }));
    });
    await waitFor(() => expect(tauriHarness.controlHermesGateway.mock.calls.some(([method]) => method === "voice.record")).toBe(true));
    const recording = tauriHarness.controlHermesGateway.mock.calls.find(([method]) => method === "voice.record");
    expect(recording?.[1]).toMatchObject({ action: "start", profile: "default" });
    const sessionId = recording?.[1]?.session_id as string;
    await act(async () => {
      tauriHarness.gatewayListeners.forEach((listener) => listener({
        type: "voice.transcript", sessionId, payload: { text: "Plan my morning" },
      }));
    });
    await waitFor(() => expect(tauriHarness.chatWithHermes).toHaveBeenCalledWith("Plan my morning"));
    expect((await screen.findAllByText("Plan my morning")).length).toBeGreaterThan(0);
    await act(async () => {
      tauriHarness.gatewayListeners.forEach((listener) => listener({
        type: "voice.transcript", sessionId, payload: { text: "Plan my morning" },
      }));
    });
    expect(tauriHarness.chatWithHermes).toHaveBeenCalledTimes(1);
  });

  it("asks an overtaken prompt again through the composer's command path, under the run rules", async () => {
    tauriHarness.nativeEnvironment = true;
    const overtaken = { messageId: "old", nodeId: "old", role: "user", authorDeviceId: "phone", authorDeviceName: "Phone",
      executorDeviceId: "desktop", executorDeviceName: "Desktop", runId: "run-old", runState: "not_run_diverged", status: "final",
      text: "Plan the food tour", parts: [{ kind: "text", partId: "p0", text: "Plan the food tour" }], finishReason: null,
      createdAt: "2026-11-20T09:00:00.000Z", displayOrdinal: 1, admission: "offline" };
    const authoredTurns: unknown[] = [];
    tauriHarness.replica.mockImplementation(async request => {
      if (request.type === "initialize") return { accountWorkspaceId: "aw-1", localDeviceId: "desktop", writerId: "desktop", authoringBlocked: false };
      if (request.type === "run_admission") return { decision: "ready" };
      if (request.type === "reserve_run_admission") return { decision: "ready", branchContext: "> Phone: quoted history" };
      // The composer authors a turn into the log; the host then finds it pending.
      if (request.type === "spine_heads") return ["genesis:assistant"];
      if (request.type === "approval_registers") return [];
      if (request.type === "projections" || request.type === "profile_templates" || request.type === "model_configs") return [];
      if (request.type === "author") {
        if (request.event.kind === "turn") authoredTurns.push(request.event);
        return { entry: {}, outcome: { outcome: "applied", head: { streamId: request.streamId, originDeviceId: "desktop", headSeq: "1", headDigest: "a".repeat(64) } } };
      }
      if (request.type === "pending_executor_turns") return authoredTurns.splice(0);
      if (request.type === "transcript") return { contract: "assistant.replicated-transcript/1", conversationId: request.conversationId,
        accountWorkspaceId: "aw-1", projectionDigest: "a".repeat(64), completeness: "complete", pendingParentCount: 0,
        items: [{ kind: "message", key: "msg:old", message: overtaken }] };
      return null;
    });
    const baseInvoke = speechHarness.invoke.getMockImplementation()!;
    speechHarness.invoke.mockImplementation(async (command, args) => {
      if (command === "assistant_desktop_harness_store") return { payload: { authorityEpoch: "authority-desktop", generation: 1 } };
      if (command === "assistant_desktop_device_capabilities") return null;
      return baseInvoke(command, args);
    });
    const user = userEvent.setup();
    try {
      render(<DesktopApp />);
      const composer = () => screen.getByRole("textbox", { name: "Message to Avatar" }) as HTMLTextAreaElement;
      await waitFor(() => expect(composer().disabled).toBe(false), { timeout: 3000 });
      // The host has run something, which is what an overtaken turn conflicts with.
      await user.type(composer(), "asked at home{Enter}");
      await user.click(await screen.findByRole("button", { name: "Ask again" }));
      expect(screen.getByText("Not run")).toBeTruthy();
      await waitFor(() => expect(tauriHarness.chatWithHermes).toHaveBeenCalledWith("> Phone: quoted history\n\nPlan the food tour"));
      expect(tauriHarness.chatWithHermes).toHaveBeenCalledTimes(2);
      const reservation = tauriHarness.replica.mock.calls.map(call => call[0]).find(request => request.type === "reserve_run_admission");
      expect(reservation).toMatchObject({ sessionId: "session-test", adapterId: "hermes-desktop-ui-test" });
    } finally { vi.unstubAllEnvs(); tauriHarness.replica.mockReset(); }
  });

  it("opens a worker linked from the chat and returns to the same draft and place", async () => {
    tauriHarness.nativeEnvironment = true;
    const message = (messageId: string, role: string, text: string, extra: Record<string, unknown> = {}) => ({ kind: "message", key: `msg:${messageId}`,
      message: { messageId, nodeId: messageId, role, authorDeviceId: "desktop", authorDeviceName: "Desktop",
        executorDeviceId: "desktop", executorDeviceName: "Desktop", runId: null, runState: null, status: "final", text,
        parts: [{ kind: "text", partId: "p0", text }], finishReason: null, createdAt: "2026-11-20T09:00:00.000Z",
        displayOrdinal: 1, admission: null, ...extra } });
    const paused = { runId: "run-w", runState: "interrupted", runErrorCode: "worker_paused" };
    const threads: Record<string, unknown[]> = {
      "assistant-companion": [
        message("u1", "user", "Look into the papers"),
        // The only trace of a task older than the loaded task threads.
        message("task-report:old", "system", "Fix the build: error\nThe compiler stopped.",
          { taskReport: { taskId: "old", state: "error", summary: "The compiler stopped." } }),
      ],
      "assistant-companion:task:live": [
        message("brief:live", "user", "Compare the papers", paused),
        message("result:live", "assistant", "Two papers read so far.", { ...paused, nodeId: "brief:live", displayOrdinal: 2 }),
      ],
      "assistant-companion:task:old": [message("brief:old", "user", "Fix the build")],
    };
    tauriHarness.replica.mockImplementation(async request => {
      if (request.type === "initialize") return { accountWorkspaceId: "aw-1", localDeviceId: "desktop", writerId: "desktop", authoringBlocked: false };
      if (request.type === "projections") return ["assistant-companion", "assistant-companion:task:live"].map(conversationId =>
        ({ conversationId, projectionDigest: "a".repeat(64), completeness: "complete", lastActivityMs: 1 }));
      if (request.type === "profile_templates" || request.type === "model_configs" || request.type === "approval_registers" || request.type === "pending_executor_turns") return [];
      if (request.type === "transcript") {
        const items = threads[request.conversationId!];
        return items ? { contract: "assistant.replicated-transcript/1", conversationId: request.conversationId, accountWorkspaceId: "aw-1",
          projectionDigest: "a".repeat(64), completeness: "complete", pendingParentCount: 0,
          ...(request.conversationId!.endsWith(":live") ? { metadata: { title: "Compare the papers" } } : {}), items } : null;
      }
      return null;
    });
    const baseInvoke = speechHarness.invoke.getMockImplementation()!;
    speechHarness.invoke.mockImplementation(async (command, args) => {
      if (command === "assistant_desktop_harness_store") return { payload: { authorityEpoch: "authority-desktop", generation: 1 } };
      if (command === "assistant_desktop_device_capabilities") return null;
      return baseInvoke(command, args);
    });
    // Two short messages cannot scroll; without this the virtualizer is scrolled past them.
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(0);
    const user = userEvent.setup();
    try {
      render(<DesktopApp />);
      const paperRow = await screen.findByRole("button", { name: /^Open Worker: Compare the papers, Paused/ }, { timeout: 3000 });
      expect(screen.getAllByRole("button", { name: /^Open Worker: Fix the build, Failed/ })).toHaveLength(1);
      expect(screen.queryByRole("tablist", { name: "Hermes profiles" })).toBeNull();
      const composer = screen.getByRole("textbox", { name: "Message to Avatar" }) as HTMLTextAreaElement;
      await waitFor(() => expect(composer.disabled).toBe(false), { timeout: 3000 });
      await user.type(composer, "half-written");

      paperRow.focus();
      await user.keyboard("{Enter}");
      const back = screen.getByRole("button", { name: "Back to conversation" });
      expect(document.activeElement).toBe(back);
      expect(within(screen.getByRole("navigation", { name: "Worker thread" })).getByText("Compare the papers")).toBeTruthy();
      expect(await screen.findByText("Two papers read so far.")).toBeTruthy();
      // A task thread takes no prompts, so the main composer is out of reach.
      expect(screen.queryByRole("textbox", { name: "Message to Avatar" })).toBeNull();
      await user.keyboard("{Escape}");
      expect(screen.queryByRole("navigation", { name: "Worker thread" })).toBeNull();
      expect(document.activeElement).toBe(paperRow);
      expect(screen.getByRole("textbox", { name: "Message to Avatar" })).toBe(composer);
      expect(composer.value).toBe("half-written");

      // The older task has no loaded thread; opening it reads its log.
      await user.click(screen.getByRole("button", { name: /^Open Worker: Fix the build/ }));
      expect(await within(screen.getByRole("region", { name: "Worker thread: Fix the build" })).findByText("Fix the build", { selector: "p" })).toBeTruthy();
      await user.click(screen.getByRole("button", { name: "Back to conversation" }));
      expect(screen.queryByRole("navigation", { name: "Worker thread" })).toBeNull();
    } finally { vi.unstubAllEnvs(); tauriHarness.replica.mockReset(); }
  });

  it("returns from device preferences to the only Assistant conversation", async () => {
    const user = userEvent.setup(); render(<DesktopApp />);
    await user.click(await screen.findByRole("button", { name: "Settings", exact: true }));
    const settingsSections = await screen.findByRole("navigation", { name: "Settings sections" });
    await user.click(within(settingsSections).getByRole("button", { name: /^Devices\b/ }));
    expect(await screen.findByRole("heading", { name: "Devices", level: 1 })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Back to chat" }));
    expect(await screen.findByRole("region", { name: "Avatar chat" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "New chat tab" })).toBeNull();
    expect(screen.getByLabelText("Window title bar").textContent?.trim()).toBe("");
  });

  it("keeps message route metadata hidden from the chat view", async () => {
    const { BeautifulMessage } = await import("@assistant/beautiful-ui/site/BeautifulMessage");
    render(<BeautifulMessage
      message={{ id: "m1", role: "assistant", text: "Hello from Windows", parts: [], status: "final", route: "WINDOWS-HOST · ollama · qwen3.5:4b" }}
      pending={false} speaking={false} onSpeak={() => {}} onStopSpeaking={() => {}}
    />);
    const article = screen.getByRole("article", { name: "assistant message" });
    expect(article.getAttribute("data-route")).toBe("WINDOWS-HOST · ollama · qwen3.5:4b");
    expect(screen.queryByText(/Ran on/)).toBeNull();
  });

  it("docks an assistant-approval card above the composer, submits the decision, and hides it after reply", async () => {
    const approvalBlock = `\`\`\`assistant-approval\n${JSON.stringify({
      title: "Apply brief reply setting?",
      detail: "Update Avatar's reply length to brief.",
      badge: "Config change",
      summary: [{ label: "Reply length", value: "Brief", previousValue: "Normal" }],
      approveLabel: "Approve & apply",
      denyLabel: "Cancel",
      approveDraft: "Approved: apply brief reply length.",
    })}\n\`\`\``;
    tauriHarness.chatWithHermes
      .mockResolvedValueOnce(approvalBlock)
      .mockResolvedValueOnce("Done, reply length is now Brief.");
    const user = userEvent.setup();
    const view = render(<DesktopApp />);
    try {
      await screen.findByText("Avatar: Ready", { selector: "[role=status]" });
      await user.type(screen.getByPlaceholderText("Message Avatar"), "Make replies shorter{Enter}");

      const approveButton = await screen.findByRole("button", { name: "Approve & apply" });
      await user.click(approveButton);

      await waitFor(() => expect(screen.queryByRole("button", { name: "Approve & apply" })).toBeNull());
      await waitFor(() => expect(tauriHarness.chatWithHermes).toHaveBeenCalledTimes(2));
      expect(tauriHarness.chatWithHermes.mock.calls[1]?.[0]).toContain("Approved: apply brief reply length.");
    } finally {
      view.unmount();
    }
  });

});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((promiseResolve, promiseReject) => {
    resolve = promiseResolve;
    reject = promiseReject;
  });
  return { promise, resolve, reject };
}

function snapshot() {
  return {
    localDevice: device("desktop", "Desktop", ["assistant.conversation.v1"]),
    connectedDevices: [device("mobile", "Mobile", ["assistant.mobile.presence"])],
    llmDevices: [],
    conversationHosts: [],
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
      kind: id === "assistant.conversation.v1" ? "host" as const : "client" as const,
      permissions: ["read" as const],
      risk: "low" as const,
      inputSchema: {},
      policy: "allow" as const,
      source: "test",
      staleAfterMs: 120_000,
      observedAt: "2026-07-03T00:00:00.000Z",
    })),
  };
}
