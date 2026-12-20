// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, waitFor, within } from "@testing-library/react";
import { DesktopApp } from "../src/ui.js";

type SnapshotDevice = {
  deviceId: string;
  displayName: string;
  platform: "browser";
  arch: string;
  hostname: string;
  trust: "paired";
  lastSeenAt: string;
  capabilities: Array<{
    id: string;
    label: string;
    kind: "client" | "llm" | "memory";
    permissions: Array<"read" | "write">;
    risk: "low" | "medium";
    inputSchema: Record<string, unknown>;
    policy: "allow";
    source: string;
    staleAfterMs: number;
    observedAt: string;
  }>;
};

type MeshSnapshot = {
  localDevice: SnapshotDevice;
  connectedDevices: SnapshotDevice[];
  llmDevices: SnapshotDevice[];
};

const flowHarness = vi.hoisted(() => ({
  e2eEvents: [] as Array<{ kind: string; detail: Record<string, unknown> }>,
  e2eEnabled: false,
  ollamaInstalled: false,
  hermesInstalled: false,
  pulledModels: [] as string[],
  selectedModel: "qwen3.5:0.8b",
  desktopLlmReady: false,
  installCalls: 0,
  hermesInstallCalls: 0,
  pullCalls: [] as string[],
  progressListeners: [] as Array<(event: {
    model: string;
    status: string;
    digest?: string | null;
    total?: number | null;
    completed?: number | null;
  }) => void>,
  localChatCalls: [] as Array<{ model: string; prompt: string }>,
  hermesChatCalls: [] as Array<{ prompt: string }>,
  desktopHosts: [] as Array<{
    selectedModel: string;
    emit(): void;
  }>,
}));

vi.mock("../src/e2e.js", () => ({
  emitE2eEvent: vi.fn((kind: string, detail: Record<string, unknown> = {}) => {
    flowHarness.e2eEvents.push({ kind, detail });
  }),
  isE2eEnabled: () => flowHarness.e2eEnabled,
  loadDesktopE2eRuntimeConfig: vi.fn(async () => null),
}));

vi.mock("../../mobile/src/e2e.js", () => ({
  emitE2eEvent: vi.fn((kind: string, detail: Record<string, unknown> = {}) => {
    flowHarness.e2eEvents.push({ kind, detail });
  }),
  isE2eEnabled: () => false,
}));

vi.mock("../src/nativeExecutorStore.js", async () => {
  const { InMemoryExecutorStore } = await import("@assistant/core/conversation");
  return { NativeExecutorStore: class extends InMemoryExecutorStore {} };
});

vi.mock("../src/tauriBridge.js", () => ({
  isTauriEnvironment: () => false,
  getNativeHermesWorkspace: vi.fn(async () => null),
  probeHermesGateway: vi.fn(async () => ({ enabled: false, available: false })),
  controlHermesGateway: vi.fn(async () => ({})),
  subscribeHermesGatewayEvents: vi.fn(async () => () => undefined),
  createTauriHermesManagementAdapter: () => ({
    capabilities: async () => ({ version: "0.19.0", acp: true, profiles: true, jobsApi: true, wakeWord: true, voiceMode: true, computerUse: true, localModels: true, unsupportedReasons: {} }),
    harnesses: async (hostDeviceId: string, authorityEpoch: string) => [{
      harnessId: `harness:${hostDeviceId}:default`, profileId: "default", hostDeviceId,
      authorityEpoch, displayName: "Hermes", status: "ready", features: ["chat", "jobs"],
      hermesVersion: "0.19.0", revision: 0, updatedAt: new Date().toISOString(),
    }],
    listJobs: async () => [],
  }),
  loadNativeDesktopDeviceId: vi.fn(async () => "desktop-first-open"),
  loadNativeDesktopComputerName: vi.fn(async () => undefined),
  loadNativeToolResultImage: vi.fn(async () => null),
  listNativePairedConversationDevices: vi.fn(async () => []),
  loadNativePairingIdentity: vi.fn(async () => null),
  storeNativePairingIdentity: vi.fn(async () => true),
  listNativeFabricPendingApprovals: vi.fn(async () => []),
  autoUpdateHermes: vi.fn(async () => null),
  getNativeFabricStatus: vi.fn(async () => ({
    databaseOk: true,
    schemaVersion: 1,
    catalogRevision: 1,
    activeLeases: 1,
    activeTools: 3,
    pendingProposals: 0,
    unacknowledgedOutbox: 0,
    auditChainOk: true,
    warnings: [],
  })),
  getSpeechModelStatus: vi.fn(async () => null),
  installSpeechModel: vi.fn(async () => null),
  cancelSpeechModelInstall: vi.fn(async () => undefined),
  transcribeLocalSamples: vi.fn(async () => null),
  subscribeSpeechModelProgress: vi.fn(async () => () => undefined),
  getAssistantSetupStatus: vi.fn(async () => null),
  subscribeAssistantSetup: vi.fn(async () => () => undefined),
  subscribeComponentDownload: vi.fn(async () => () => undefined),
  vramBudget: vi.fn(async () => null),
  prepareVramCappedOllamaModel: vi.fn(async (model: string) => model),
  invokeNativeHistoryReplica: vi.fn(async () => undefined),
  nativeAppMaintenance: vi.fn(async () => { throw new Error("Unexpected host maintenance request"); }),
  TauriHermesHarnessAdapter: class {
    readonly metadata = {
      id: "hermes-production-flow-test",
      name: "Hermes production flow test",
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
    async doctor() { return { ready: flowHarness.hermesInstalled, installed: flowHarness.hermesInstalled, version: flowHarness.hermesInstalled ? "0.19.0" : undefined, message: flowHarness.hermesInstalled ? "Hermes ready" : "Hermes missing", missingSetup: flowHarness.hermesInstalled ? [] : ["hermes"] }; }
    async diagnostics() { return { healthy: true, running: true, recoverable: true, details: {} }; }
    async *install() {}
    async start() {}
    async recover() {}
    async configureToolBroker() {}
    async listSessions() { return []; }
    async createSession() { return "session-flow"; }
    async loadSession(sessionId: string) { return { sessionId }; }
    async *prompt(sessionId: string, input: { text: string; requestId: string }) {
      flowHarness.hermesChatCalls.push({ prompt: input.text });
      yield { kind: "complete", sessionId, requestId: input.requestId, text: `hermes handled: ${input.text}` };
    }
    async cancel() {}
    async respondToPermission() {}
    async stop() {}
  },
  getOllamaStatus: vi.fn(async (selectedModel?: string) => {
    const selected = selectedModel ?? "qwen3.5:0.8b";
    flowHarness.selectedModel = selected;
    return {
      installed: flowHarness.ollamaInstalled,
      serverReachable: flowHarness.ollamaInstalled,
      models: [...flowHarness.pulledModels],
      recommendedModel: "qwen3.5:0.8b",
      selectedModel: selected,
      status: flowHarness.ollamaInstalled && flowHarness.pulledModels.includes(selected)
        ? "ready"
        : flowHarness.ollamaInstalled
          ? "available"
          : "missing",
    };
  }),
  installOllama: vi.fn(async () => {
    flowHarness.installCalls += 1;
    flowHarness.ollamaInstalled = true;
    return true;
  }),
  startOllama: vi.fn(async () => flowHarness.ollamaInstalled),
  getHermesStatus: vi.fn(async () => ({
    installed: flowHarness.hermesInstalled,
    version: flowHarness.hermesInstalled ? "0.19.0" : null,
    python: "3.13",
    status: flowHarness.hermesInstalled ? "ready" : "missing",
    missingSetup: flowHarness.hermesInstalled ? [] : ["hermes-agent[acp]==0.19.0"],
    home: "/tmp/hermes",
    message: flowHarness.hermesInstalled ? "Hermes ready" : "Hermes missing",
  })),
  installHermes: vi.fn(async () => {
    flowHarness.hermesInstallCalls += 1;
    flowHarness.hermesInstalled = true;
    return {
      installed: true,
      version: "0.19.0",
      python: "3.13",
      status: "ready",
      missingSetup: [],
      home: "/tmp/hermes",
      message: "Hermes ready",
    };
  }),
  subscribeHermesProgress: vi.fn(async () => () => undefined),
  pullOllamaModel: vi.fn(async (model: string) => {
    flowHarness.pullCalls.push(model);
    flowHarness.selectedModel = model;
    if (!flowHarness.pulledModels.includes(model)) {
      flowHarness.pulledModels.push(model);
    }
    return true;
  }),
  subscribeOllamaProgress: vi.fn(async (listener: (event: {
    model: string;
    status: string;
    digest?: string | null;
    total?: number | null;
    completed?: number | null;
  }) => void) => {
    flowHarness.progressListeners.push(listener);
    return () => {
      flowHarness.progressListeners = flowHarness.progressListeners.filter((candidate) => candidate !== listener);
    };
  }),
  chatWithOllama: vi.fn(async (model: string, prompt: string) => {
    flowHarness.localChatCalls.push({ model, prompt });
    return `desktop ${model} handled: ${prompt}`;
  }),
  chatWithHermes: vi.fn(async (prompt: string) => {
    flowHarness.hermesChatCalls.push({ prompt });
    return `hermes handled: ${prompt}`;
  }),
}));

vi.mock("../src/meshHost.js", () => {
  class FakeDesktopMeshHost {
    selectedModel: string;
    readonly deviceId = "desktop-first-open";
    readonly runtime = "native";
    private currentSnapshot = desktopSnapshot();
    private readonly listeners = new Set<(snapshot: MeshSnapshot) => void>();
    private readonly subscribers = new Set<() => void>();
    readonly subscribe = (listener: () => void): (() => void) => {
      this.subscribers.add(listener);
      return () => {
        this.subscribers.delete(listener);
      };
    };
    readonly getSnapshot = () => this.currentSnapshot;

    async updateAuth(): Promise<void> {}

    constructor(_config: unknown, selectedModel: string) {
      this.selectedModel = selectedModel;
      flowHarness.desktopHosts.push(this);
    }

    onSnapshot(listener: (snapshot: MeshSnapshot) => void): () => void {
      this.listeners.add(listener);
      listener(this.currentSnapshot);
      return () => {
        this.listeners.delete(listener);
      };
    }

    async start(): Promise<void> {
      this.emit();
    }

    async stop(): Promise<void> {}

    setHarnessHandler(): void {}

    async sendHarnessMessage(): Promise<void> {}

    setModel(model: string, options: { llmReady?: boolean } = {}): void {
      this.selectedModel = model;
      flowHarness.selectedModel = model;
      flowHarness.desktopLlmReady = options.llmReady ?? flowHarness.desktopLlmReady;
      this.emit();
    }

    emit(): void {
      this.currentSnapshot = desktopSnapshot();
      for (const listener of this.listeners) {
        listener(this.currentSnapshot);
      }
      for (const listener of this.subscribers) {
        listener();
      }
    }
  }

  return {
    desktopDisplayName: (configured: string, osComputerName?: string) => osComputerName || configured,
    createDesktopMeshHostFromEnv: (selectedModel: string) => new FakeDesktopMeshHost({}, selectedModel),
    DesktopMeshHost: FakeDesktopMeshHost,
  };
});

afterEach(() => {
  cleanup();
  flowHarness.e2eEvents.length = 0;
  flowHarness.e2eEnabled = false;
  flowHarness.ollamaInstalled = false;
  flowHarness.hermesInstalled = false;
  flowHarness.pulledModels.length = 0;
  flowHarness.selectedModel = "qwen3.5:0.8b";
  flowHarness.desktopLlmReady = false;
  flowHarness.installCalls = 0;
  flowHarness.hermesInstallCalls = 0;
  flowHarness.pullCalls.length = 0;
  flowHarness.progressListeners.length = 0;
  flowHarness.localChatCalls.length = 0;
  flowHarness.hermesChatCalls.length = 0;
  flowHarness.desktopHosts.length = 0;
  vi.clearAllMocks();
});

describe("production first-open assistant flow", () => {
  it("auto-drives first-open setup and waits for the signed mobile workspace probe", async () => {
    flowHarness.e2eEnabled = true;
    const desktop = render(<DesktopApp />);
    const desktopView = within(desktop.container);

    await waitFor(() => expect(flowHarness.installCalls).toBe(1));
    await waitFor(() => expect(flowHarness.pullCalls).toEqual(["qwen3.5:0.8b"]));
    await waitFor(() => expect(flowHarness.hermesInstallCalls).toBe(1));
    await waitFor(() =>
      expect(flowHarness.e2eEvents).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: "hermes-install-ok" }),
        expect.objectContaining({
          kind: "hermes-status",
          detail: expect.objectContaining({ ready: true }),
        }),
      ])),
    );
    expect(flowHarness.desktopHosts.at(-1)?.selectedModel).toBe("qwen3.5:0.8b");
    expect(flowHarness.hermesChatCalls).toEqual([]);
    expect(desktopView.queryByText("hello from native desktop e2e")).toBeNull();
  });
});

function desktopSnapshot(): MeshSnapshot {
  return {
    localDevice: desktopDevice(),
    connectedDevices: [mobileDevice()],
    llmDevices: [],
  };
}

function desktopDevice(): SnapshotDevice {
  const capabilities: Array<[string, string, SnapshotDevice["capabilities"][number]["kind"], "low" | "medium"]> = [
    ["assistant.memory.search", "Search local assistant memory", "memory", "low"],
    ["assistant.skills.list", "List assistant skills", "host", "low"],
  ];
  if (flowHarness.desktopLlmReady) {
    capabilities.unshift(["assistant.conversation.v1", "Assistant conversation host", "llm", "medium"]);
  }
  return device("desktop-first-open", "Desktop", capabilities);
}

function mobileDevice(): SnapshotDevice {
  return device("mobile-first-open", "Mobile", [
    ["assistant.mobile.presence", "Mobile companion presence", "client", "low"],
  ]);
}

function device(
  deviceId: string,
  displayName: string,
  capabilities: Array<[string, string, SnapshotDevice["capabilities"][number]["kind"], "low" | "medium"]>,
): SnapshotDevice {
  return {
    deviceId,
    displayName,
    platform: "browser",
    arch: "test",
    hostname: displayName,
    trust: "paired",
    lastSeenAt: "2026-07-04T00:00:00.000Z",
    capabilities: capabilities.map(([id, label, kind, risk]) => ({
      id,
      label,
      kind,
      permissions: kind === "memory" ? ["read"] : ["read"],
      risk,
      inputSchema: { type: "object" },
      policy: "allow",
      source: "production-flow-test",
      staleAfterMs: 120_000,
      observedAt: "2026-07-04T00:00:00.000Z",
    })),
  };
}
