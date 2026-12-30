import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import type { HarnessAdapter, HarnessEvent } from "@assistant/adapters";
import {
  ConversationWorkspaceController,
  conversationWorkspaceValueDigest,
  DEVICE_ACCESS_REVOKED,
  createDeviceEnrollmentResult,
  createPairingIdentity,
  signConversationWorkspaceEnvelope,
  verifyDeviceEnrollmentRequest,
  type ConversationWorkspaceEnvelope,
  type PairedDeviceRecord,
} from "@assistant/core/conversation";
import { ConversationHostService } from "../../desktop/src/conversationHostService.js";
import { ConversationWorkspaceHostProtocol } from "../../desktop/src/conversationWorkspaceHostProtocol.js";
import { MobileBrowserMeshChat, mobileCapabilities, supportsAlwaysOnDaemon } from "../src/main.js";
import { HarnessRpcError, isOfflineTransportError } from "@assistant/core/harness-fleet";

type FakeControlPlaneInstance = {
  readonly signalActivity: ReturnType<typeof vi.fn>;
  readonly enrollmentRequests: any[];
  readonly workspaceEnvelopes: ConversationWorkspaceEnvelope[];
  readonly harnessMessages: any[];
  startCalls: number;
  stopCalls: number;
  subscribeCalls: number;
  unsubscribeCalls: number;
  nextStartError?: Error;
  nextSnapshotError?: Error;
  nextSendError?: Error;
  emit(snapshot: unknown): void;
  emitConversation(message: unknown): Promise<void>;
  emitHarness(message: unknown): Promise<void>;
  snapshot(): any;
};

const controlPlaneHarness = vi.hoisted(() => ({
  instances: [] as FakeControlPlaneInstance[],
  hostDevices: ["desktop"] as string[],
  /** Holds OpenRTC startup open until it settles. */
  startGate: undefined as Promise<void> | undefined,
  workspaceHandler: null as null | ((
    envelope: ConversationWorkspaceEnvelope,
    plane: FakeControlPlaneInstance,
  ) => Promise<void>),
}));

const e2eHarness = vi.hoisted(() => ({
  enabled: false,
  events: [] as Array<{ kind: string; detail: Record<string, unknown> }>,
}));

vi.mock("../src/e2e.js", () => ({
  emitE2eEvent: vi.fn((kind: string, detail: Record<string, unknown> = {}) => {
    e2eHarness.events.push({ kind, detail });
  }),
  isE2eEnabled: () => e2eHarness.enabled,
}));

vi.mock("@assistant/core/browser", async () => {
  const { openRtcStartupFailureMessage } = await import("../../../packages/core/src/openrtc/startupFailure.js");
  const device = (deviceId: string, capabilityIds: string[]) => ({
    deviceId,
    displayName: deviceId === "desktop" ? "Desktop host" : deviceId,
    platform: "browser" as const,
    arch: "test",
    hostname: deviceId,
    trust: "paired" as const,
    lastSeenAt: "2026-07-23T00:00:00.000Z",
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
      observedAt: "2026-07-23T00:00:00.000Z",
    })),
  });

  type FakeSnapshot = {
    localDevice: ReturnType<typeof device>;
    connectedDevices: Array<ReturnType<typeof device>>;
    llmDevices: Array<ReturnType<typeof device>>;
    conversationHosts: Array<ReturnType<typeof device>>;
    conversationHostCandidates?: Array<ReturnType<typeof device>>;
    applicationRouteRevision?: number;
  };

  class FakeControlPlane {
    readonly deviceId: string;
    readonly signalActivity = vi.fn();
    readonly enrollmentRequests: any[] = [];
    readonly workspaceEnvelopes: ConversationWorkspaceEnvelope[] = [];
    readonly harnessMessages: any[] = [];
    startCalls = 0;
    stopCalls = 0;
    subscribeCalls = 0;
    unsubscribeCalls = 0;
    nextStartError?: Error;
    nextSnapshotError?: Error;
    nextSendError?: Error;
    private storeListener?: () => void;
    private currentSnapshot: FakeSnapshot;
    private readonly onConversationMessage?: (message: unknown) => void | Promise<void>;
    private readonly onHarnessMessage?: (message: unknown) => void | Promise<void>;

    constructor(config: {
      deviceId: string;
      onConversationMessage?: (message: unknown) => void | Promise<void>;
      onHarnessMessage?: (message: unknown) => void | Promise<void>;
    }) {
      this.deviceId = config.deviceId;
      this.onConversationMessage = config.onConversationMessage;
      this.onHarnessMessage = config.onHarnessMessage;
      const hosts = controlPlaneHarness.hostDevices.map((id) =>
        device(id, ["assistant.conversation.v1"])
      );
      this.currentSnapshot = {
        localDevice: device(config.deviceId, ["assistant.mobile.presence"]),
        connectedDevices: hosts,
        llmDevices: [],
        conversationHosts: hosts,
      };
      controlPlaneHarness.instances.push(this);
    }

    async start(): Promise<void> {
      this.startCalls += 1;
      await controlPlaneHarness.startGate;
      if (this.nextStartError) {
        const error = this.nextStartError;
        this.nextStartError = undefined;
        this.clear();
        throw error;
      }
    }

    async stop(): Promise<void> {
      this.stopCalls += 1;
      this.clear();
    }

    subscribe(listener: () => void): () => void {
      this.subscribeCalls += 1;
      if (this.nextSnapshotError) {
        const error = this.nextSnapshotError;
        this.nextSnapshotError = undefined;
        throw error;
      }
      this.storeListener = listener;
      return () => {
        this.unsubscribeCalls += 1;
        this.storeListener = undefined;
      };
    }

    snapshot(): FakeSnapshot {
      return this.currentSnapshot;
    }

    getSnapshot(): FakeSnapshot {
      return this.currentSnapshot;
    }

    emit(snapshot: FakeSnapshot): void {
      this.currentSnapshot = snapshot;
      this.storeListener?.();
    }

    async emitConversation(message: unknown): Promise<void> {
      await this.onConversationMessage?.(message);
    }

    async emitHarness(message: unknown): Promise<void> {
      await this.onHarnessMessage?.(message);
    }

    async sendHarnessMessage(message: unknown): Promise<void> {
      this.harnessMessages.push(message);
    }

    async sendConversationDeviceEnrollmentRequest(request: any): Promise<void> {
      this.enrollmentRequests.push(request);
    }

    async waitForConversationTarget(
      targetDeviceId: string,
      timeoutMs: number,
      signal?: AbortSignal,
    ): Promise<void> {
      const deadline = Date.now() + timeoutMs;
      while (
        !this.currentSnapshot.conversationHosts.some((device) => device.deviceId === targetDeviceId)
        && Date.now() < deadline
      ) {
        if (signal?.aborted) {
          throw signal.reason;
        }
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
      if (!this.currentSnapshot.conversationHosts.some((device) => device.deviceId === targetDeviceId)) {
        throw new Error(`Conversation target ${targetDeviceId} is not currently routable.`);
      }
    }

    async sendConversationWorkspaceEnvelope(
      envelope: ConversationWorkspaceEnvelope,
    ): Promise<void> {
      this.workspaceEnvelopes.push(envelope);
      if (this.nextSendError) throw this.nextSendError;
      await controlPlaneHarness.workspaceHandler?.(envelope, this);
    }

    private clear(): void {
      this.currentSnapshot = {
        ...this.currentSnapshot,
        connectedDevices: [],
        llmDevices: [],
        conversationHosts: [],
      };
    }
  }

  return {
    openRtcStartupFailureMessage,
    assistantBrowserOpenRtcConfigFromEnv: vi.fn(() => ({
      apiKey: "pk_test",
      deviceId: "mobile-from-env",
      displayName: "Phone",
      runtime: "native",
    })),
    createBrowserCapability: (params: Record<string, unknown>) => ({
      ...params,
      permissions: params.permissions ?? ["read"],
      risk: "low",
      inputSchema: {},
      policy: "allow",
      staleAfterMs: 120_000,
      observedAt: "2026-07-23T00:00:00.000Z",
    }),
    createAssistantBrowserOpenRtcControlPlane: (config: ConstructorParameters<typeof FakeControlPlane>[0]) =>
      new FakeControlPlane(config),
  };
});

// This fake plane has no history responder. Model an empty successful
// browser bootstrap instead of waiting for a real host RPC to time out.
beforeEach(() => {
  vi.spyOn(ConversationWorkspaceController.prototype, "requestRecentHistory").mockResolvedValue([]);
});

afterEach(() => {
  vi.restoreAllMocks();
  controlPlaneHarness.instances.length = 0;
  controlPlaneHarness.hostDevices = ["desktop"];
  controlPlaneHarness.workspaceHandler = null;
  e2eHarness.enabled = false;
  e2eHarness.events.length = 0;
});

function pairedPersistence() {
  let identity: import("@assistant/core/conversation").PairingIdentity | null = null;
  return {
    loadIdentity: () => identity,
    storeIdentity: (value: import("@assistant/core/conversation").PairingIdentity) => {
      identity = value;
    },
    loadHost: () => ({
      accountId: "assistant-test-user",
      hostDeviceId: "desktop",
      hostSigningPublicKey: { kty: "EC", crv: "P-256", x: "test-x", y: "test-y" },
      enrollmentEpoch: "enrollment-1",
      hostEpoch: "host-epoch-1",
      workspaceProtocolVersions: ["1.5"],
      harnessAuthorityEpoch: "authority-desktop",
      enrolledAt: "2026-07-23T00:00:00.000Z",
    }),
    storeHost: vi.fn(),
    clearHost: vi.fn(),
    loadComputers: () => [],
    storeComputers: vi.fn(),
  };
}

describe("mobile app shell", () => {
  const principalId = "assistant-test-user";
  const auth = { getAssertion: async () => "test-assertion" };
  it("stays thin and avoids promising always-on daemon behavior", () => {
    expect(supportsAlwaysOnDaemon()).toBe(false);
    expect(mobileCapabilities).toEqual([
      { id: "pairing.approve", backgroundMode: "foreground", thinCompanionOnly: true },
      { id: "notification.create", backgroundMode: "finite-background-task", thinCompanionOnly: true },
      { id: "presence.publish", backgroundMode: "system-scheduled", thinCompanionOnly: true },
      { id: "share.intent", backgroundMode: "foreground", thinCompanionOnly: true },
      { id: "hook.emit.lightweight", backgroundMode: "finite-background-task", thinCompanionOnly: true },
    ]);
  });

  it("keeps Tauri mobile config thin and notification-capable", async () => {
    const config = JSON.parse(await readFile(join(process.cwd(), "src-tauri", "tauri.conf.json"), "utf8"));
    const capability = await readFile(
      join(process.cwd(), "src-tauri", "capabilities", "mobile-main.json"),
      "utf8",
    );
    const buildRs = await readFile(join(process.cwd(), "src-tauri", "build.rs"), "utf8");
    expect(config.identifier).toBe("app.openrtc.avatar.mobile");
    expect(capability).toContain("openrtc-tauri-plugin:default");
    expect(capability).toContain("notification:default");
  });

  it("uses one synchronized reconnect path instead of a duplicate outbox flush", async () => {
    const source = await readFile(join(process.cwd(), "src", "browserMeshChat.ts"), "utf8");

    expect(source).not.toContain("void this.workspaceController?.flushOutbox()");
    expect(source).toContain("void this.synchronizeWorkspace()");
  });

  it("keeps a terminal admission error visible after a later delivery notice", async () => {
    const mobile = new MobileBrowserMeshChat({ apiKey: "pk", auth, principalId,
      deviceId: "phone", displayName: "Phone", deviceEnrollmentPersistence: pairedPersistence() });
    const plane = controlPlaneHarness.instances.at(-1)!;
    plane.nextStartError = new Error("HTTP error: 402 Payment Required");
    await expect(mobile.start()).rejects.toThrow("402");
    (mobile as any).connectionMessage = "Hermes task delivery is waiting for the host to reconnect.";
    (mobile as any).invalidateView();
    expect(mobile.view().connectionMessage).toContain("HTTP 402");
    await expect(mobile.hostModelStatus()).rejects.toThrow("HTTP 402");
    expect(plane.harnessMessages).toEqual([]);
    await mobile.stop();
  });

  it("waits for capability activation before a host model query or response deadline", async () => {
    const mobile = new MobileBrowserMeshChat({ apiKey: "pk", auth, principalId,
      deviceId: "phone", displayName: "Phone", deviceEnrollmentPersistence: pairedPersistence() });
    const plane = controlPlaneHarness.instances.at(-1)!;
    (mobile as any).enrolledHost = await pairedPersistence().loadHost();
    let rejectActivation!: (error: Error) => void;
    (mobile as any).startPromise = new Promise<void>((_resolve, reject) => { rejectActivation = reject; });
    const query = mobile.hostModelStatus();
    const result = expect(query).rejects.toThrow("HTTP 402");
    await Promise.resolve();
    expect(plane.harnessMessages).toEqual([]);
    expect((mobile as any).pendingHarnessCommands.size).toBe(0);
    rejectActivation(new Error("HTTP error: 402 Payment Required"));
    await result;
    expect(plane.harnessMessages).toEqual([]);
    await mobile.stop();
  });

  it("replays the canonical durable outbox only while the paired host is routable", async () => {
    const mobile = new MobileBrowserMeshChat({
      apiKey: "pk",
      auth,
      principalId,
      deviceId: "phone",
      displayName: "Phone",
      deviceEnrollmentPersistence: pairedPersistence(),
    });
    const plane = controlPlaneHarness.instances.at(-1)!;
    const flushOutbox = vi.fn().mockResolvedValue(1);
    (mobile as any).enrolledHost = { hostDeviceId: "desktop" };
    (mobile as any).workspaceController = { flushOutbox };
    (mobile as any).workspaceStatus = "current";

    await (mobile as any).flushDueOutbox();
    expect(flushOutbox).toHaveBeenCalledOnce();

    plane.emit({
      ...plane.snapshot(),
      connectedDevices: [],
      conversationHosts: [],
      llmDevices: [],
    });
    await (mobile as any).flushDueOutbox();
    expect(flushOutbox).toHaveBeenCalledOnce();
  });

  it("targets the enrolled Hermes authority and converges canonical fleet results", async () => {
    const mobile = new MobileBrowserMeshChat({
      apiKey: "pk",
      auth,
      principalId,
      deviceId: "phone",
      displayName: "Phone",
      deviceEnrollmentPersistence: pairedPersistence(),
    });
    const plane = controlPlaneHarness.instances.at(-1)!;
    (mobile as any).started = true;
    (mobile as any).enrolledHost = await pairedPersistence().loadHost();
    await mobile.refreshHarnessFleet();
    expect(plane.harnessMessages).toHaveLength(1);
    const command = plane.harnessMessages[0];
    expect(command).toMatchObject({
      type: "command",
      targetDeviceId: "desktop",
      harnessId: "hermes:desktop:default",
      authorityEpoch: "authority-desktop",
      command: { action: "fleet.list", expectedAuthorityEpoch: "authority-desktop" },
    });
    await plane.emitHarness({
      protocolVersion: 1,
      type: "result",
      messageId: "result-fleet",
      senderDeviceId: "desktop",
      targetDeviceId: "phone",
      harnessId: "hermes:desktop:default",
      authorityEpoch: "authority-desktop",
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      commandId: command.command.commandId,
      action: "fleet.list",
      status: "completed",
      payload: [{
        harnessId: "hermes:desktop:default",
        profileId: "default",
        hostDeviceId: "desktop",
        authorityEpoch: "authority-desktop",
        displayName: "Hermes",
        status: "ready",
        features: ["chat", "jobs"],
        hermesVersion: "0.19.0",
        revision: 1,
        updatedAt: new Date().toISOString(),
      }],
    });
    expect(mobile.view()).toMatchObject({
      selectedHarnessId: "hermes:desktop:default",
      harnessFleet: { harnesses: { "hermes:desktop:default": { status: "ready" } } },
    });
  });

  it("waits for task-edit results and surfaces a stale revision without dropping the caller draft", async () => {
    const mobile = new MobileBrowserMeshChat({
      apiKey: "pk",
      auth,
      principalId,
      deviceId: "phone",
      displayName: "Phone",
      deviceEnrollmentPersistence: pairedPersistence(),
    });
    const plane = controlPlaneHarness.instances.at(-1)!;
    (mobile as any).enrolledHost = await pairedPersistence().loadHost();
    const update = mobile.updateHarnessTask("job-1", 3, {
      name: "My newer briefing",
      schedule: "0 9 * * *",
      timezone: "America/Chicago",
    });
    await vi.waitFor(() => expect(plane.harnessMessages).toHaveLength(1));
    const command = plane.harnessMessages[0];
    expect(command.command).toMatchObject({
      action: "jobs.update",
      jobId: "job-1",
      expectedRevision: 3,
      patch: {
        name: "My newer briefing",
        schedule: { kind: "cron", expression: "0 9 * * *", timezone: "America/Chicago" },
      },
    });
    await plane.emitHarness({
      protocolVersion: 1,
      type: "result",
      messageId: "result-conflict",
      senderDeviceId: "desktop",
      targetDeviceId: "phone",
      harnessId: "hermes:desktop:default",
      authorityEpoch: "authority-desktop",
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      commandId: command.command.commandId,
      action: "jobs.update",
      status: "conflict",
      canonicalRevision: 4,
      error: { code: "revision_conflict", message: "Task changed on another device." },
    });
    await expect(update).rejects.toMatchObject({
      message: "Task changed on another device.",
      result: { status: "conflict", canonicalRevision: 4 },
    });
    expect(mobile.view().harnessPendingActions).toEqual([]);
  });

  describe("profile role.execute client", () => {
    const model = { version: 1 as const, provider: "llamacpp", connectionId: "llamacpp", model: "qwen3.6:27b" };

    async function enrolledMobile(harnessOnline = true) {
      const mobile = new MobileBrowserMeshChat({
        apiKey: "pk", auth, principalId, deviceId: "phone", displayName: "Phone",
        deviceEnrollmentPersistence: pairedPersistence(),
      });
      const plane = controlPlaneHarness.instances.at(-1)!;
      (mobile as any).started = true;
      (mobile as any).enrolledHost = await pairedPersistence().loadHost();
      if (harnessOnline) {
        const snapshot = plane.snapshot();
        const withHarness = (device: any) => ({
          ...device,
          capabilities: [...device.capabilities, { ...device.capabilities[0], id: "assistant.harness.v1", kind: "host" }],
        });
        plane.emit({ ...snapshot, connectedDevices: snapshot.connectedDevices.map(withHarness), conversationHosts: snapshot.conversationHosts.map(withHarness) });
      }
      return { mobile, plane };
    }

    function roleResult(command: any, overrides: Record<string, unknown> = {}) {
      return {
        protocolVersion: 1, type: "result", messageId: `result-${command.command.commandId}`,
        senderDeviceId: "desktop", targetDeviceId: "phone", harnessId: command.harnessId, authorityEpoch: command.authorityEpoch,
        issuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString(),
        commandId: command.command.commandId, action: "role.execute", status: "completed",
        payload: { profileId: "default", hostDeviceId: "desktop", modelUsed: model, replyText: "From the desktop.", latencyMs: 42 },
        ...overrides,
      };
    }

    it("sends one role.execute to the enrolled host and resolves only its authoritative result", async () => {
      const { mobile, plane } = await enrolledMobile();
      const turn = mobile.executeProfileRoleOnHost({ profileId: "default", deviceId: "desktop", prompt: "Plan my day", model });
      await vi.waitFor(() => expect(plane.harnessMessages).toHaveLength(1));
      const command = plane.harnessMessages[0];
      expect(command).toMatchObject({
        type: "command", targetDeviceId: "desktop", harnessId: "hermes:desktop:default", authorityEpoch: "authority-desktop",
        command: { action: "role.execute", profileId: "default", prompt: "Plan my day", modelOverride: model },
      });
      // A turn is not durable: a reconnect must not replay it after a backup answered.
      expect(await (mobile as any).harnessDelivery.pending()).toEqual([]);
      await plane.emitHarness(roleResult(command, { authorityEpoch: "authority-stale" }));
      await plane.emitHarness(roleResult(command));
      await expect(turn).resolves.toMatchObject({ hostDeviceId: "desktop", replyText: "From the desktop.", latencyMs: 42 });
    });

    it("fails as an offline transport error when the host's harness is not reachable", async () => {
      const { mobile, plane } = await enrolledMobile(false);
      const error = await mobile.executeProfileRoleOnHost({ profileId: "default", deviceId: "desktop", prompt: "Hi", model }).catch((caught) => caught);
      expect(error).toBeInstanceOf(Error);
      expect(isOfflineTransportError(error)).toBe(true);
      expect(plane.harnessMessages).toEqual([]);
    });

    it("keeps a host rejection distinct from an offline host so no backup runs", async () => {
      const { mobile, plane } = await enrolledMobile();
      const turn = mobile.executeProfileRoleOnHost({ profileId: "default", deviceId: "desktop", prompt: "Hi", model });
      await vi.waitFor(() => expect(plane.harnessMessages).toHaveLength(1));
      await plane.emitHarness(roleResult(plane.harnessMessages[0], {
        status: "rejected", payload: undefined, error: { code: "policy_denied", message: "This device may not run that profile." },
      }));
      const error = await turn.catch((caught) => caught);
      expect(error).toBeInstanceOf(HarnessRpcError);
      expect(error.message).toBe("This device may not run that profile.");
      expect(isOfflineTransportError(error)).toBe(false);
    });

    it("rejects a reply for another profile or device", async () => {
      const { mobile, plane } = await enrolledMobile();
      const turn = mobile.executeProfileRoleOnHost({ profileId: "default", deviceId: "desktop", prompt: "Hi", model });
      await vi.waitFor(() => expect(plane.harnessMessages).toHaveLength(1));
      await plane.emitHarness(roleResult(plane.harnessMessages[0], {
        payload: { profileId: "assistant-coder", hostDeviceId: "desktop", modelUsed: model, replyText: "x", latencyMs: 1 },
      }));
      await expect(turn).rejects.toThrow("another profile or device");
    });

    it("refuses a host other than the enrolled one", async () => {
      const { mobile, plane } = await enrolledMobile();
      await expect(mobile.executeProfileRoleOnHost({ profileId: "default", deviceId: "laptop", prompt: "Hi", model }))
        .rejects.toThrow("enrolled Hermes host");
      expect(plane.harnessMessages).toEqual([]);
    });
  });

  it("binds a migration command to one explicit target host, harness, profile, and authority", async () => {
    const mobile = new MobileBrowserMeshChat({
      apiKey: "pk",
      auth,
      principalId,
      deviceId: "phone",
      displayName: "Phone",
      deviceEnrollmentPersistence: pairedPersistence(),
    });
    const plane = controlPlaneHarness.instances.at(-1)!;
    (mobile as any).enrolledHost = await pairedPersistence().loadHost();
    (mobile as any).selectedHarnessId = "hermes:desktop:default";
    (mobile as any).harnessFleet = {
      harnesses: {
        "hermes:desktop:default": {
          harnessId: "hermes:desktop:default", profileId: "default", hostDeviceId: "desktop",
          authorityEpoch: "authority-desktop", displayName: "Hermes", status: "ready",
          features: ["chat", "jobs"], hermesVersion: "0.19.0", revision: 1,
          updatedAt: "2026-08-09T00:00:00.000Z",
        },
        "hermes:desktop-b:automation": {
          harnessId: "hermes:desktop-b:automation", profileId: "automation", hostDeviceId: "desktop-b",
          authorityEpoch: "authority-desktop-b", displayName: "Automation", status: "ready",
          features: ["chat", "jobs"], hermesVersion: "0.19.0", revision: 1,
          updatedAt: "2026-08-09T00:00:00.000Z",
        },
      },
      jobs: {}, migrations: {}, runs: {},
    };
    await mobile.migrateHarnessTask("job-1", 7, "hermes:desktop-b:automation");
    expect(plane.harnessMessages.at(-1)).toMatchObject({
      targetDeviceId: "desktop",
      harnessId: "hermes:desktop:default",
      command: {
        action: "jobs.migrate",
        jobId: "job-1",
        expectedRevision: 7,
        targetHostDeviceId: "desktop-b",
        targetHarnessId: "hermes:desktop-b:automation",
        targetProfileId: "automation",
        targetAuthorityEpoch: "authority-desktop-b",
      },
    });
  });

  it("changes the enrolled host model even when another harness is selected", async () => {
    const mobile = new MobileBrowserMeshChat({
      apiKey: "pk", auth, principalId, deviceId: "phone", displayName: "Phone",
      deviceEnrollmentPersistence: pairedPersistence(),
    });
    const plane = controlPlaneHarness.instances.at(-1)!;
    (mobile as any).started = true;
    (mobile as any).enrolledHost = await pairedPersistence().loadHost();
    (mobile as any).selectedHarnessId = "hermes:other:default";
    (mobile as any).harnessFleet = {
      harnesses: {
        "hermes:desktop:default": {
          harnessId: "hermes:desktop:default", profileId: "default", hostDeviceId: "desktop",
          authorityEpoch: "authority-desktop", displayName: "Desktop", status: "ready",
          features: ["chat", "local_model"], revision: 1, updatedAt: new Date().toISOString(),
        },
        "hermes:other:default": {
          harnessId: "hermes:other:default", profileId: "default", hostDeviceId: "other",
          authorityEpoch: "authority-other", displayName: "Other", status: "ready",
          features: ["chat", "local_model"], revision: 1, updatedAt: new Date().toISOString(),
        },
      },
      jobs: {}, migrations: {}, runs: {},
    };
    const configured = mobile.configureHostModel("ollama", "qwen3.5:2b");
    await vi.waitFor(() => expect(plane.harnessMessages).toHaveLength(1));
    const read = plane.harnessMessages[0];
    const profileRevision = `sha256:${"a".repeat(64)}`;
    await plane.emitHarness({
      protocolVersion: 1, type: "result", messageId: "result-model-status",
      senderDeviceId: "desktop", targetDeviceId: "phone", harnessId: "hermes:desktop:default",
      authorityEpoch: "authority-desktop", issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      commandId: read.command.commandId, action: "model.status", status: "completed",
      payload: { supported: true, provider: "ollama", availableModels: ["qwen3.5:2b"], profileRevision },
    });
    await vi.waitFor(() => expect(plane.harnessMessages).toHaveLength(2));
    const command = plane.harnessMessages[1];
    expect(command).toMatchObject({
      targetDeviceId: "desktop", harnessId: "hermes:desktop:default", authorityEpoch: "authority-desktop",
      command: { action: "model.configure", connectionId: "ollama", model: "qwen3.5:2b", expectedProfileRevision: profileRevision },
    });
    await plane.emitHarness({
      protocolVersion: 1, type: "result", messageId: "result-model",
      senderDeviceId: "desktop", targetDeviceId: "phone", harnessId: "hermes:desktop:default",
      authorityEpoch: "authority-desktop", issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      commandId: command.command.commandId, action: "model.configure", status: "completed",
      payload: { supported: true, provider: "ollama", selectedModel: "qwen3.5:2b", availableModels: ["qwen3.5:0.8b", "qwen3.5:2b"] },
    });
    await expect(configured).resolves.toMatchObject({ selectedModel: "qwen3.5:2b" });
    expect(plane.harnessMessages.at(-1)?.command).toMatchObject({ action: "fleet.list" });
    expect(plane.harnessMessages.at(-1)).toMatchObject({ targetDeviceId: "desktop", harnessId: "hermes:desktop:default" });
  });

  it("loads host model.catalog with localRuntime, falls back cleanly on older hosts, and clears cached state on host switch", async () => {
    const persistence = pairedPersistence();
    const mobile = new MobileBrowserMeshChat({
      apiKey: "pk",
      auth,
      principalId,
      deviceId: "phone",
      displayName: "Phone",
      deviceEnrollmentPersistence: persistence,
    });
    await mobile.start();
    const plane = controlPlaneHarness.instances.at(-1)!;

    const catalogPromise = mobile.hostModelCatalog();
    await vi.waitFor(() => expect(plane.harnessMessages).toHaveLength(1));
    const catalogCommand = plane.harnessMessages[0];
    expect(catalogCommand.command).toMatchObject({ action: "model.catalog" });
    await plane.emitHarness({
      protocolVersion: 1,
      type: "result",
      messageId: "result-catalog",
      senderDeviceId: "desktop",
      targetDeviceId: "phone",
      harnessId: "hermes:desktop:default",
      authorityEpoch: "authority-desktop",
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      commandId: catalogCommand.command.commandId,
      action: "model.catalog",
      status: "completed",
      payload: {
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
        },
      },
    });
    const loaded = await catalogPromise;
    expect(loaded.localRuntime?.autoStatus).toBe("ready");
    expect(mobile.view().hostModelCatalog?.localRuntime?.activeModelId).toBe("qwen3.5-4b-q8");

    // Older host rejects model.catalog without setting connectionMessage, then falls back to model.status.
    const fallbackPromise = mobile.hostModelCatalog();
    await vi.waitFor(() => expect(plane.harnessMessages).toHaveLength(2));
    const unsupportedCatalogCmd = plane.harnessMessages[1];
    await plane.emitHarness({
      protocolVersion: 1,
      type: "result",
      messageId: "result-catalog-old",
      senderDeviceId: "desktop",
      targetDeviceId: "phone",
      harnessId: "hermes:desktop:default",
      authorityEpoch: "authority-desktop",
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      commandId: unsupportedCatalogCmd.command.commandId,
      action: "model.catalog",
      status: "error",
      error: { code: "hermes_management_error", message: "This Hermes host does not expose a model catalog." },
    });
    await vi.waitFor(() => expect(plane.harnessMessages).toHaveLength(3));
    const statusFallbackCmd = plane.harnessMessages[2];
    expect(statusFallbackCmd.command).toMatchObject({ action: "model.status" });
    await plane.emitHarness({
      protocolVersion: 1,
      type: "result",
      messageId: "result-legacy-status",
      senderDeviceId: "desktop",
      targetDeviceId: "phone",
      harnessId: "hermes:desktop:default",
      authorityEpoch: "authority-desktop",
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      commandId: statusFallbackCmd.command.commandId,
      action: "model.status",
      status: "completed",
      payload: { supported: true, provider: "ollama", selectedModel: "qwen3.5:0.8b", availableModels: ["qwen3.5:0.8b"] },
    });
    const fallbackCatalog = await fallbackPromise;
    expect(fallbackCatalog.localRuntime).toBeUndefined();
    expect(mobile.view().connectionMessage).toBeUndefined();

    // Switching hosts clears cached catalog and emits zero model/runtime mutations.
    const secondHost = {
      ...plane.snapshot().conversationHosts[0],
      deviceId: "desktop-b",
      displayName: "Desktop B",
    };
    plane.emit({
      ...plane.snapshot(),
      connectedDevices: [...plane.snapshot().connectedDevices, secondHost],
      conversationHosts: [...plane.snapshot().conversationHosts, secondHost],
    });
    mobile.selectDevice("desktop-b");
    await vi.waitFor(() => expect(plane.enrollmentRequests.at(-1)?.targetDeviceId).toBe("desktop-b"));
    expect(mobile.view().hostModelCatalog).toBeUndefined();
    expect(plane.harnessMessages.map((entry) => entry.command.action)).toEqual([
      "model.catalog",
      "model.catalog",
      "model.status",
    ]);
    await mobile.stop();
  });

  it("sends profile commands to the profile's own host and accepts that host's reply", async () => {
    const mobile = new MobileBrowserMeshChat({
      apiKey: "pk", auth, principalId, deviceId: "phone", displayName: "Phone",
      deviceEnrollmentPersistence: pairedPersistence(),
    });
    const plane = controlPlaneHarness.instances.at(-1)!;
    (mobile as any).started = true;
    (mobile as any).enrolledHost = await pairedPersistence().loadHost();
    const descriptor = (host: string, profile: string) => ({
      harnessId: `hermes:${host}:${profile}`, profileId: profile, hostDeviceId: host, authorityEpoch: `authority-${host}`,
      displayName: profile, status: "ready", features: ["chat"], revision: 1, updatedAt: new Date().toISOString(),
    });
    (mobile as any).harnessFleet = {
      harnesses: { "hermes:desktop:default": descriptor("desktop", "default"), "hermes:other:notes": descriptor("other", "notes") },
      jobs: {}, migrations: {}, runs: {},
    };
    const read = mobile.requestProfileCommand({ harnessId: "hermes:other:notes" }, { action: "profile.read", profileId: "notes" });
    await vi.waitFor(() => expect(plane.harnessMessages).toHaveLength(1));
    const command = plane.harnessMessages[0];
    expect(command).toMatchObject({
      targetDeviceId: "other", harnessId: "hermes:other:notes", authorityEpoch: "authority-other",
      command: { action: "profile.read", profileId: "notes" },
    });
    await plane.emitHarness({
      protocolVersion: 1, type: "result", messageId: "result-profile",
      senderDeviceId: "other", targetDeviceId: "phone", harnessId: "hermes:other:notes",
      authorityEpoch: "authority-other", issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      commandId: command.command.commandId, action: "profile.read", status: "completed", payload: { profileId: "notes" },
    });
    await expect(read).resolves.toMatchObject({ payload: { profileId: "notes" } });

    const created = mobile.requestProfileCommand({ hostDeviceId: "other" }, {
      action: "profile.create", profileId: "reading-1", displayName: "Reading", template: "general",
    });
    await vi.waitFor(() => expect(plane.harnessMessages).toHaveLength(2));
    expect(plane.harnessMessages[1]).toMatchObject({ targetDeviceId: "other", harnessId: "hermes:other:notes", command: { action: "profile.create" } });
    created.catch(() => undefined);
    await expect(mobile.requestProfileCommand({ harnessId: "hermes:gone:x" }, { action: "profile.read", profileId: "x" }))
      .rejects.toThrow("no longer available");
  });

  it("lets a secondary roster host change only its own profiles and answer only its own commands", async () => {
    const mobile = new MobileBrowserMeshChat({
      apiKey: "pk", auth, principalId, deviceId: "phone", displayName: "Phone",
      deviceEnrollmentPersistence: pairedPersistence(),
    });
    const plane = controlPlaneHarness.instances.at(-1)!;
    (mobile as any).started = true;
    (mobile as any).enrolledHost = await pairedPersistence().loadHost();
    const descriptor = (host: string, profile: string, displayName = profile) => ({
      harnessId: `hermes:${host}:${profile}`, profileId: profile, hostDeviceId: host, authorityEpoch: `authority-${host}`,
      displayName, status: "ready", features: ["chat"], revision: 1, updatedAt: new Date().toISOString(),
    });
    (mobile as any).harnessFleet = {
      cursor: "desktop-cursor",
      harnesses: { "hermes:desktop:default": descriptor("desktop", "default"), "hermes:other:notes": descriptor("other", "notes") },
      jobs: {}, migrations: {}, runs: {},
    };
    const envelope = (harnessId: string, extra: Record<string, unknown>) => ({
      protocolVersion: 1, senderDeviceId: "other", targetDeviceId: "phone", harnessId,
      authorityEpoch: harnessId.startsWith("hermes:desktop") ? "authority-desktop" : "authority-other",
      issuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString(), ...extra,
    });
    // Impersonating the enrolled host's profile, or deleting it, is ignored.
    await plane.emitHarness(envelope("hermes:desktop:default", {
      type: "event", messageId: "event-spoof", eventId: "event-spoof", event: "fleet.changed", sequence: 5, cursor: "other-5",
      payload: descriptor("desktop", "default", "Hijacked"),
    }));
    await plane.emitHarness(envelope("hermes:desktop:default", {
      type: "event", messageId: "event-remove", eventId: "event-remove", event: "fleet.removed", sequence: 6, cursor: "other-6",
    }));
    // An unsolicited roster result must not replace the roster.
    await plane.emitHarness(envelope("hermes:other:notes", {
      type: "result", messageId: "result-spoof", commandId: "command-never-sent", action: "fleet.list",
      status: "completed", payload: [descriptor("other", "notes")],
    }));
    expect((mobile as any).harnessFleet.harnesses["hermes:desktop:default"]).toMatchObject({ displayName: "default" });
    expect(Object.keys((mobile as any).harnessFleet.harnesses)).toHaveLength(2);
    // Its own profile change is applied without moving the enrolled host's cursor.
    await plane.emitHarness(envelope("hermes:other:notes", {
      type: "event", messageId: "event-own", eventId: "event-own", event: "fleet.changed", sequence: 7, cursor: "other-7",
      payload: { ...descriptor("other", "notes", "Notes v2"), revision: 2 },
    }));
    expect((mobile as any).harnessFleet.harnesses["hermes:other:notes"]).toMatchObject({ displayName: "Notes v2" });
    expect((mobile as any).harnessFleet.cursor).toBe("desktop-cursor");
  });

  it("renews the active chat subscription when OpenRTC projects a replacement route", async () => {
    const mobile = new MobileBrowserMeshChat({
      apiKey: "pk", auth, principalId, deviceId: "phone", displayName: "Phone",
      deviceEnrollmentPersistence: pairedPersistence(),
    });
    const plane = controlPlaneHarness.instances.at(-1)!;
    const renewActiveConversationSubscription = vi.fn().mockResolvedValue(undefined);
    (mobile as any).enrolledHost = { hostDeviceId: "desktop" };
    (mobile as any).workspaceHostWasOnline = true;
    (mobile as any).workspaceRouteRevision = 1;
    (mobile as any).workspaceController = {
      flushOutbox: vi.fn().mockResolvedValue(0),
      renewActiveConversationSubscription,
      getViewSnapshot: () => ({ outbox: [], projections: {} }),
    };

    (mobile as any).applyPlaneSnapshot({ ...plane.snapshot(), applicationRouteRevision: 2 });
    await vi.waitFor(() => expect(renewActiveConversationSubscription).toHaveBeenCalledOnce());
    (mobile as any).applyPlaneSnapshot({ ...plane.snapshot(), applicationRouteRevision: 2 });
    expect(renewActiveConversationSubscription).toHaveBeenCalledOnce();
  });

  it("does not select a connected non-host device", async () => {
    const mobile = new MobileBrowserMeshChat({
      apiKey: "pk",
      auth,
      principalId,
      deviceId: "phone",
      displayName: "Phone",
      deviceEnrollmentPersistence: pairedPersistence(),
    });
    await mobile.start();
    const plane = controlPlaneHarness.instances.at(-1)!;
    plane.emit({
      ...plane.snapshot(),
      connectedDevices: [
        ...plane.snapshot().connectedDevices,
        { ...plane.snapshot().localDevice, deviceId: "camera", capabilities: [] },
      ],
    });
    mobile.selectDevice("camera");
    expect(mobile.view().selectedDeviceId).toBe("desktop");
    await mobile.stop();
  });

  it("auto-enrolls only after the user-scoped Assistant host becomes routable", async () => {
    controlPlaneHarness.hostDevices = [];
    const persistence = {
      loadIdentity: () => null,
      storeIdentity: vi.fn(),
      loadHost: () => null,
      storeHost: vi.fn(),
      clearHost: vi.fn(),
    };
    const hostIdentity = await createPairingIdentity("desktop");
    const mobile = new MobileBrowserMeshChat({
      apiKey: "pk",
      auth,
      principalId,
      deviceId: "phone",
      displayName: "Phone",
      deviceEnrollmentPersistence: persistence,
    });
    await mobile.start();
    const plane = controlPlaneHarness.instances.at(-1)!;

    expect(plane.enrollmentRequests).toEqual([]);
    plane.emit({
      ...plane.snapshot(),
      connectedDevices: [{
        ...plane.snapshot().localDevice,
        deviceId: "desktop",
        capabilities: [{
          id: "assistant.conversation.v1",
          label: "assistant.conversation.v1",
          kind: "host",
          permissions: ["read"],
          risk: "low",
          inputSchema: {},
          policy: "allow",
          source: "test",
          staleAfterMs: 120_000,
          observedAt: "2026-07-23T00:00:00.000Z",
        }],
      }],
      conversationHosts: [{
        ...plane.snapshot().localDevice,
        deviceId: "desktop",
        capabilities: [{
          id: "assistant.conversation.v1",
          label: "assistant.conversation.v1",
          kind: "host",
          permissions: ["read"],
          risk: "low",
          inputSchema: {},
          policy: "allow",
          source: "test",
          staleAfterMs: 120_000,
          observedAt: "2026-07-23T00:00:00.000Z",
        }],
      }],
    });
    await vi.waitFor(() => expect(plane.enrollmentRequests).toHaveLength(1));
    const request = plane.enrollmentRequests[0]!;
    const verified = await verifyDeviceEnrollmentRequest(request.request, {
      expectedSenderDeviceId: "phone",
      expectedTargetDeviceId: "desktop",
    });
    await plane.emitConversation({
      type: "device_enrollment_result",
      payload: {
        senderDeviceId: "desktop",
        targetDeviceId: "phone",
        result: await createDeviceEnrollmentResult(hostIdentity, {
          requestId: verified.requestId,
          targetDeviceId: "phone",
          accepted: true,
          message: "Signed-in device connected.",
          enrollmentEpoch: "enrollment-launch-1",
          hostEpoch: "host-launch-1",
          harnessAuthorityEpoch: "authority-desktop",
          workspaceProtocolVersions: ["1.5"],
        }),
      },
    });

    await vi.waitFor(() => expect(mobile.view().enrollmentStatus).toBe("enrolled"));
    expect(mobile.view()).toMatchObject({
      enrollmentStatus: "enrolled",
      enrolledHostDeviceId: "desktop",
      selectedDeviceId: "desktop",
    });
    await mobile.stop();
  });

  it.each([true, false])("refreshes an old workspace enrollment with pinned host verification (trusted=%s)", async (trusted) => {
    controlPlaneHarness.hostDevices = [];
    const host = await createPairingIdentity("desktop");
    const client = await createPairingIdentity("phone");
    const oldEnrollment = {
      accountId: principalId,
      hostDeviceId: "desktop",
      hostSigningPublicKey: host.publicKey,
      enrollmentEpoch: "enrollment-existing",
      hostEpoch: "host-epoch-1",
      workspaceProtocolVersions: ["1.4"],
      enrolledAt: "2026-07-23T00:00:00.000Z",
    };
    const persistence = {
      loadIdentity: () => client, storeIdentity: vi.fn(),
      loadHost: () => oldEnrollment, storeHost: vi.fn(), clearHost: vi.fn(),
    };
    const mobile = new MobileBrowserMeshChat({
      apiKey: "pk", auth, principalId, deviceId: "phone", displayName: "Phone",
      deviceEnrollmentPersistence: persistence,
    });
    await mobile.start();
    const plane = controlPlaneHarness.instances.at(-1)!;
    expect(plane.enrollmentRequests).toHaveLength(0);
    expect(plane.workspaceEnvelopes).toHaveLength(0);
    const onlineHost = { ...plane.snapshot().localDevice, deviceId: "desktop" };
    const online = { ...plane.snapshot(), connectedDevices: [onlineHost], conversationHosts: [onlineHost], applicationRouteRevision: 1 };
    plane.emit(online);
    await vi.waitFor(() => expect(plane.enrollmentRequests).toHaveLength(1));
    plane.emit({ ...online, applicationRouteRevision: 2 });
    expect(plane.enrollmentRequests).toHaveLength(1);
    const request = await verifyDeviceEnrollmentRequest(plane.enrollmentRequests[0]!.request, {
      expectedSenderDeviceId: "phone", expectedTargetDeviceId: "desktop",
    });
    const signer = trusted ? host : await createPairingIdentity("desktop");
    await plane.emitConversation({
      type: "device_enrollment_result",
      payload: {
        senderDeviceId: "desktop", targetDeviceId: "phone",
        result: await createDeviceEnrollmentResult(signer, {
          requestId: request.requestId, targetDeviceId: "phone", accepted: true,
          message: "Signed-in device connected.", enrollmentEpoch: "enrollment-existing",
          hostEpoch: "host-epoch-1", harnessAuthorityEpoch: "authority-desktop",
          workspaceProtocolVersions: ["1.5"],
        }),
      },
    });
    expect(persistence.clearHost).not.toHaveBeenCalled();
    if (trusted) {
      await vi.waitFor(() => expect(mobile.view().workspaceStatus).toBe("current"));
      expect(persistence.storeHost).toHaveBeenCalledWith(expect.objectContaining({ hostSigningPublicKey: host.publicKey, workspaceProtocolVersions: ["1.5"] }));
    } else {
      expect(persistence.storeHost).not.toHaveBeenCalled();
      expect(plane.workspaceEnvelopes).toHaveLength(0);
      expect(mobile.view().enrollmentStatus).toBe("error");
    }
    await mobile.stop();
  });

  it("re-enrolls an admitted host after its signing key rotates", async () => {
    const oldHost = await createPairingIdentity("desktop");
    const rotatedHost = await createPairingIdentity("desktop");
    const client = await createPairingIdentity("phone");
    const persistence = {
      loadIdentity: () => client,
      storeIdentity: vi.fn(),
      loadHost: () => ({
        accountId: "assistant-test-user",
        hostDeviceId: "desktop",
        hostSigningPublicKey: oldHost.publicKey,
        enrollmentEpoch: "enrollment-before-rotation",
        hostEpoch: "host-epoch-1",
        workspaceProtocolVersions: ["1.5"],
        enrolledAt: "2026-07-23T00:00:00.000Z",
      }),
      storeHost: vi.fn(),
      clearHost: vi.fn(),
    };
    const mobile = new MobileBrowserMeshChat({
      apiKey: "pk",
      auth,
      principalId,
      deviceId: "phone",
      displayName: "Phone",
      deviceEnrollmentPersistence: persistence,
    });
    await mobile.start();
    const plane = controlPlaneHarness.instances.at(-1)!;
    // Startup sends a quiet re-confirmation to the online host.
    await vi.waitFor(() => expect(plane.enrollmentRequests.length).toBeGreaterThan(0));
    const requestsBeforeRotation = plane.enrollmentRequests.length;
    await plane.emitConversation({
      type: "workspace",
      payload: await signConversationWorkspaceEnvelope(rotatedHost, {
        targetDeviceId: "phone",
        pairingEpoch: "enrollment-before-rotation",
        hostEpoch: "host-epoch-1",
        payload: {
          kind: "workspace_error",
          requestId: null,
          commandId: null,
          conversationId: null,
          code: "internal_error",
          message: "Host signing key rotated.",
          retryable: true,
          emittedAt: new Date().toISOString(),
        },
      }),
    });
    await vi.waitFor(() => expect(plane.enrollmentRequests.length).toBeGreaterThan(requestsBeforeRotation));
    const request = await verifyDeviceEnrollmentRequest(plane.enrollmentRequests.at(-1)!.request, {
      expectedSenderDeviceId: "phone",
      expectedTargetDeviceId: "desktop",
    });
    await plane.emitConversation({
      type: "device_enrollment_result",
      payload: {
        senderDeviceId: "desktop",
        targetDeviceId: "phone",
        result: await createDeviceEnrollmentResult(rotatedHost, {
          requestId: request.requestId,
          targetDeviceId: "phone",
          accepted: true,
          message: "Signed-in device connected.",
          enrollmentEpoch: "enrollment-after-rotation",
          hostEpoch: "host-epoch-1",
          harnessAuthorityEpoch: "authority-desktop",
          workspaceProtocolVersions: ["1.5"],
        }),
      },
    });
    await vi.waitFor(() => expect(mobile.view().enrollmentStatus).toBe("enrolled"));
    expect(persistence.storeHost).toHaveBeenCalledWith(expect.objectContaining({
      hostSigningPublicKey: rotatedHost.publicKey,
      enrollmentEpoch: "enrollment-after-rotation",
    }));
    await mobile.stop();
  });

  it("opens the phone's saved history before OpenRTC connects", async () => {
    let connect!: () => void;
    controlPlaneHarness.startGate = new Promise((resolve) => { connect = resolve; });
    const invoke = vi.fn(async (request: { type: string }) => request.type === "initialize"
      ? { accountWorkspaceId: "account-workspace", localDeviceId: "phone", writerId: "phone", authoringBlocked: false }
      : request.type === "transcript" ? null : []);
    const mobile = new MobileBrowserMeshChat({
      apiKey: "pk", auth, principalId, deviceId: "phone", displayName: "Phone",
      deviceEnrollmentPersistence: pairedPersistence(), replicatedHistory: { invoke },
    });
    const started = mobile.start();
    try {
      await vi.waitFor(() => expect(mobile.replicatedHistory).toBeDefined());
      expect(mobile.view().workspaceStatus).toBe("syncing");
      expect(controlPlaneHarness.instances.at(-1)!.startCalls).toBe(1);
    } finally {
      connect();
      controlPlaneHarness.startGate = undefined;
      await started;
      await mobile.stop();
    }
  });

  it("opens saved history before OpenRTC confirms an SDK-owned device id", async () => {
    let connect!: () => void;
    controlPlaneHarness.startGate = new Promise((resolve) => { connect = resolve; });
    const invoke = vi.fn(async (request: { type: string }) => request.type === "initialize"
      ? { accountWorkspaceId: "account-workspace", localDeviceId: "phone", writerId: "phone", authoringBlocked: false }
      : request.type === "transcript" ? null : []);
    // Production phones let OpenRTC own the device id; the identity saved last launch opens history.
    const persistence = pairedPersistence();
    persistence.storeIdentity(await createPairingIdentity("phone"));
    const mobile = new MobileBrowserMeshChat({
      apiKey: "pk", auth, principalId, deviceId: "phone", displayName: "Phone", useSdkDeviceIdentity: true,
      deviceEnrollmentPersistence: persistence, replicatedHistory: { invoke },
    });
    const started = mobile.start();
    try {
      await vi.waitFor(() => expect(mobile.replicatedHistory).toBeDefined());
      expect(mobile.view().workspace).toBeDefined();
    } finally {
      connect();
      controlPlaneHarness.startGate = undefined;
      await started;
      await mobile.stop();
    }
  });

  it("enrolls with the account's other computers too, keeping the chosen one", async () => {
    controlPlaneHarness.hostDevices = ["desktop", "studio"];
    const persistence = pairedPersistence();
    const invoke = vi.fn(async (request: { type: string }) => request.type === "initialize"
      ? { accountWorkspaceId: "account-workspace", localDeviceId: "phone", writerId: "phone", authoringBlocked: false }
      : request.type === "transcript" ? null : []);
    const mobile = new MobileBrowserMeshChat({
      apiKey: "pk", auth, principalId, deviceId: "phone", displayName: "Phone",
      deviceEnrollmentPersistence: persistence, replicatedHistory: { invoke },
    });
    await mobile.start();
    const plane = controlPlaneHarness.instances.at(-1)!;
    const studioRequest = () => plane.enrollmentRequests.find(request => request.targetDeviceId === "studio");
    await vi.waitFor(() => expect(studioRequest()).toBeDefined());
    const request = await verifyDeviceEnrollmentRequest(studioRequest()!.request, {
      expectedSenderDeviceId: "phone", expectedTargetDeviceId: "studio",
    });
    const studio = await createPairingIdentity("studio");
    await plane.emitConversation({
      type: "device_enrollment_result",
      payload: {
        senderDeviceId: "studio", targetDeviceId: "phone",
        result: await createDeviceEnrollmentResult(studio, {
          requestId: request.requestId, targetDeviceId: "phone", accepted: true, message: "Signed-in device connected.",
          enrollmentEpoch: "enrollment-studio", hostEpoch: "host-epoch-studio", harnessAuthorityEpoch: "authority-studio",
          workspaceProtocolVersions: ["1.5"],
        }),
      },
    });
    await vi.waitFor(() => expect(persistence.storeComputers).toHaveBeenCalledWith([expect.objectContaining({
      hostDeviceId: "studio", enrollmentEpoch: "enrollment-studio", hostSigningPublicKey: studio.publicKey,
    })]));
    // Opening again is what trusts the newly saved key natively.
    await vi.waitFor(() => expect(invoke.mock.calls.filter(([call]) => call.type === "initialize")).toHaveLength(2));
    expect(mobile.view().enrolledHostDeviceId).toBe("desktop");
    expect(persistence.storeHost).not.toHaveBeenCalled();
    await mobile.stop();
  });

  it("starts enrollment with a stable host when several Hermes hosts are online", async () => {
    controlPlaneHarness.hostDevices = [];
    const mobile = new MobileBrowserMeshChat({
      apiKey: "pk",
      auth,
      principalId,
      deviceId: "phone",
      displayName: "Phone",
      deviceEnrollmentPersistence: {
        loadIdentity: () => null,
        storeIdentity: vi.fn(),
        loadHost: () => null,
        storeHost: vi.fn(),
        clearHost: vi.fn(),
      },
    });
    await mobile.start();
    const plane = controlPlaneHarness.instances.at(-1)!;
    const host = (deviceId: string) => ({
      ...plane.snapshot().localDevice,
      deviceId,
      capabilities: [{
        id: "assistant.conversation.v1",
        label: "Conversation",
        kind: "host" as const,
        permissions: ["read"],
        risk: "low" as const,
        inputSchema: {},
        policy: "allow" as const,
        source: "test",
        staleAfterMs: 120_000,
        observedAt: "2026-07-23T00:00:00.000Z",
      }],
    });
    plane.emit({
      ...plane.snapshot(),
      connectedDevices: [host("host-a"), host("host-b")],
      conversationHosts: [host("host-a"), host("host-b")],
    });
    await vi.waitFor(() => expect(plane.enrollmentRequests).toHaveLength(1));
    expect(plane.enrollmentRequests[0]?.targetDeviceId).toBe("host-a");
    expect(mobile.view().enrollmentStatus).toBe("enrolling");
    await mobile.stop();
  });

  it("forgets a saved host that left the account roster and enrolls with an online host", async () => {
    const persistence = pairedPersistence();
    const mobile = new MobileBrowserMeshChat({
      apiKey: "pk", auth, principalId, deviceId: "phone", displayName: "Phone",
      deviceEnrollmentPersistence: persistence,
    });
    await mobile.start();
    const plane = controlPlaneHarness.instances.at(-1)!;
    const replacement = { ...plane.snapshot().conversationHosts[0], deviceId: "host-new" };

    // Offline but still in the account: keep waiting for it.
    plane.emit({ ...plane.snapshot(), connectedDevices: [], conversationHosts: [], knownDeviceIds: ["desktop", "phone"] });
    await Promise.resolve();
    expect(persistence.clearHost).not.toHaveBeenCalled();

    // Gone from the account (for example its device id changed): enroll with the online host.
    plane.emit({
      ...plane.snapshot(),
      connectedDevices: [replacement],
      conversationHosts: [replacement],
      knownDeviceIds: ["host-new", "phone"],
    });
    await vi.waitFor(() => expect(persistence.clearHost).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(plane.enrollmentRequests.at(-1)?.targetDeviceId).toBe("host-new"));
    await mobile.stop();
  });

  it("asks a new computer once while snapshots repeat, and stays connected after the request would have timed out", async () => {
    controlPlaneHarness.hostDevices = [];
    const host = await createPairingIdentity("desktop");
    const mobile = new MobileBrowserMeshChat({
      apiKey: "pk", auth, principalId, deviceId: "phone", displayName: "Phone",
      deviceEnrollmentPersistence: { ...pairedPersistence(), loadHost: () => null },
    });
    await mobile.start();
    const plane = controlPlaneHarness.instances.at(-1)!;
    let reach!: () => void;
    const reachable = new Promise<void>(resolve => { reach = resolve; });
    const wait = vi.spyOn(plane, "waitForConversationTarget").mockReturnValue(reachable);
    const timers = vi.spyOn(globalThis, "setTimeout");
    const onlineHost = { ...plane.snapshot().localDevice, deviceId: "desktop", capabilities: [{ capabilityId: "assistant.conversation.v1" }] } as never;
    const online = { ...plane.snapshot(), connectedDevices: [onlineHost], conversationHosts: [onlineHost] };
    plane.emit(online);
    await vi.waitFor(() => expect(wait).toHaveBeenCalled());
    for (let index = 0; index < 3; index += 1) {
      plane.emit({ ...online });
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    reach();
    await vi.waitFor(() => expect(plane.enrollmentRequests.length).toBeGreaterThan(0));
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(plane.enrollmentRequests).toHaveLength(1);

    const request = await verifyDeviceEnrollmentRequest(plane.enrollmentRequests[0]!.request, {
      expectedSenderDeviceId: "phone", expectedTargetDeviceId: "desktop",
    });
    await plane.emitConversation({
      type: "device_enrollment_result",
      payload: {
        senderDeviceId: "desktop", targetDeviceId: "phone",
        result: await createDeviceEnrollmentResult(host, {
          requestId: request.requestId, targetDeviceId: "phone", accepted: true,
          message: "Signed-in device connected.", enrollmentEpoch: "enrollment-1",
          hostEpoch: "host-epoch-1", harnessAuthorityEpoch: "authority-desktop",
          workspaceProtocolVersions: ["1.5"],
        }),
      },
    });
    await vi.waitFor(() => expect(mobile.view().enrollmentStatus).toBe("enrolled"));
    // Run every enrollment deadline that was armed, as 30 seconds later.
    for (const [callback, delay] of timers.mock.calls) if (delay === 30_000) (callback as () => void)();
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(mobile.view().enrollmentStatus).toBe("enrolled");
    await mobile.stop();
  });

  it("proposes a browser's prompt to its computer instead of asking for a local history", async () => {
    const mobile = new MobileBrowserMeshChat({
      apiKey: "pk", auth, principalId, deviceId: "browser", displayName: "Browser",
      deviceEnrollmentPersistence: pairedPersistence(),
    });
    await mobile.start();
    const plane = controlPlaneHarness.instances.at(-1)!;
    await vi.waitFor(() => expect(mobile.view().workspaceStatus).toBe("current"));
    const sent = mobile.sendConversationPrompt("Hello from the web");
    const stopped = expect(sent).rejects.toThrow("The computer was changed.");
    await vi.waitFor(() => expect(plane.workspaceEnvelopes.at(-1)?.payload).toMatchObject({
      kind: "turn_propose", turn: { text: "Hello from the web", executorDeviceId: "desktop", authorDeviceId: "browser" },
    }));
    // Nothing accepted it, so it is reported unsent rather than quietly lost.
    await mobile.stop();
    await stopped;
  });

  it("quietly re-confirms its enrollment when the saved host comes online", async () => {
    const mobile = new MobileBrowserMeshChat({
      apiKey: "pk", auth, principalId, deviceId: "phone", displayName: "Phone",
      deviceEnrollmentPersistence: pairedPersistence(),
    });
    await mobile.start();
    const plane = controlPlaneHarness.instances.at(-1)!;
    await vi.waitFor(() => expect(plane.enrollmentRequests.some((request) => request.targetDeviceId === "desktop")).toBe(true));
    expect(mobile.view().enrollmentStatus).toBe("enrolled");
    await mobile.stop();
  });

  it.each([
    { refusal: "a revoked phone", message: DEVICE_ACCESS_REVOKED, status: "error" },
    { refusal: "a host that is still starting", message: "Conversation storage is still starting.", status: "current" },
  ])("syncs beside the refresh, and ends as $status when $refusal is refused mid-sync", async ({ message, status }) => {
    const host = await createPairingIdentity("desktop");
    const saved = pairedPersistence();
    let finishSync!: () => void;
    const renew = vi.spyOn(ConversationWorkspaceController.prototype, "renewActiveConversationSubscription")
      .mockReturnValue(new Promise(resolve => { finishSync = resolve; }));
    const mobile = new MobileBrowserMeshChat({
      apiKey: "pk", auth, principalId, deviceId: "phone", displayName: "Phone",
      deviceEnrollmentPersistence: { ...saved, loadHost: () => ({ ...saved.loadHost(), hostSigningPublicKey: host.publicKey as never }) },
    });
    const started = mobile.start();
    const plane = controlPlaneHarness.instances.at(-1)!;
    // Sync is under way while the host has not answered the refresh.
    await vi.waitFor(() => expect(renew).toHaveBeenCalled());
    await vi.waitFor(() => expect(plane.enrollmentRequests).toHaveLength(1));
    expect(mobile.view().workspaceStatus).toBe("syncing");
    const refresh = await verifyDeviceEnrollmentRequest(plane.enrollmentRequests[0]!.request, {
      expectedSenderDeviceId: "phone", expectedTargetDeviceId: "desktop",
    });
    await plane.emitConversation({ type: "device_enrollment_result", payload: {
      senderDeviceId: "desktop", targetDeviceId: "phone",
      result: await createDeviceEnrollmentResult(host, { requestId: refresh.requestId, targetDeviceId: "phone", accepted: false, message }),
    } });
    finishSync();
    await started;
    expect(mobile.view()).toMatchObject({ workspaceStatus: status, connectionMessage: message,
      enrollmentStatus: status === "current" ? "enrolled" : "error" });
    await mobile.stop();
  });

  it("can select another online Hermes host without promoting the old host cache", async () => {
    const persistence = pairedPersistence();
    const mobile = new MobileBrowserMeshChat({
      apiKey: "pk",
      auth,
      principalId,
      deviceId: "phone",
      displayName: "Phone",
      deviceEnrollmentPersistence: persistence,
    });
    await mobile.start();
    const plane = controlPlaneHarness.instances.at(-1)!;
    const secondHost = {
      ...plane.snapshot().conversationHosts[0],
      deviceId: "desktop-b",
    };
    plane.emit({
      ...plane.snapshot(),
      connectedDevices: [...plane.snapshot().connectedDevices, secondHost],
      conversationHosts: [...plane.snapshot().conversationHosts, secondHost],
    });
    mobile.selectDevice("desktop-b");
    await vi.waitFor(() => expect(plane.enrollmentRequests.at(-1)?.targetDeviceId).toBe("desktop-b"));
    expect(persistence.clearHost).toHaveBeenCalledOnce();
    expect(mobile.view().workspace?.conversations ?? []).toEqual([]);
    await mobile.stop();
  });

  it("can switch from a client-mode pinned peer to an unsettled conversationHostCandidate", async () => {
    const persistence = pairedPersistence();
    const mobile = new MobileBrowserMeshChat({
      apiKey: "pk",
      auth,
      principalId,
      deviceId: "phone",
      displayName: "Phone",
      deviceEnrollmentPersistence: persistence,
    });
    await mobile.start();
    const plane = controlPlaneHarness.instances.at(-1)!;
    const pinnedClientPeer = {
      ...plane.snapshot().localDevice,
      deviceId: "desktop",
      displayName: "MacBook Pro",
      capabilities: [{
        ...plane.snapshot().localDevice.capabilities[0]!,
        id: "assistant.desktop.presence",
        label: "assistant.desktop.presence",
        kind: "client" as const,
      }],
    };
    const windowsHostCandidate = {
      ...plane.snapshot().conversationHosts[0]!,
      deviceId: "desktop-win",
      displayName: "WINDOWS-HOST",
    };
    plane.emit({
      ...plane.snapshot(),
      connectedDevices: [pinnedClientPeer],
      conversationHosts: [],
      conversationHostCandidates: [windowsHostCandidate],
    });

    // Tapping the client-mode peer must not trigger a switch or re-select it.
    mobile.selectDevice("desktop");
    expect(persistence.clearHost).not.toHaveBeenCalled();

    // Selecting a dialable host candidate clears the stale pin and begins enrolling
    // even before its OpenRTC application route settles into conversationHosts.
    mobile.selectDevice("desktop-win");
    await vi.waitFor(() => expect(persistence.clearHost).toHaveBeenCalledOnce());
    expect(mobile.view().enrollmentStatus).toBe("enrolling");

    plane.emit({
      ...plane.snapshot(),
      connectedDevices: [pinnedClientPeer, windowsHostCandidate],
      conversationHosts: [windowsHostCandidate],
      conversationHostCandidates: [windowsHostCandidate],
    });
    await vi.waitFor(() => expect(plane.enrollmentRequests.at(-1)?.targetDeviceId).toBe("desktop-win"));
    await mobile.stop();
  });

  it("signals unsent input only to the enrolled host and removes the listener at stop", async () => {
    const events = new EventTarget();
    vi.stubGlobal("window", events);
    try {
      const mobile = new MobileBrowserMeshChat({
        apiKey: "pk", auth, principalId, deviceId: "phone", displayName: "Phone",
        deviceEnrollmentPersistence: pairedPersistence(),
      });
      await mobile.start();
      const plane = controlPlaneHarness.instances.at(-1)!;
      events.dispatchEvent(new Event("input"));
      expect(plane.signalActivity).toHaveBeenCalledExactlyOnceWith("desktop");
      await mobile.stop();
      events.dispatchEvent(new Event("input"));
      expect(plane.signalActivity).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps start/stop and external-store subscription idempotent", async () => {
    const mobile = new MobileBrowserMeshChat({
      apiKey: "pk",
      auth,
      principalId,
      deviceId: "phone",
      displayName: "Phone",
      deviceEnrollmentPersistence: pairedPersistence(),
    });
    const listener = vi.fn();
    const unsubscribe = mobile.subscribe(listener);
    await mobile.start();
    await mobile.start();
    const plane = controlPlaneHarness.instances.at(-1)!;
    expect(plane.startCalls).toBe(1);
    expect(plane.subscribeCalls).toBe(1);
    expect(mobile.view().selectedDeviceId).toBe("desktop");
    await mobile.stop();
    expect(plane.stopCalls).toBe(1);
    expect(plane.unsubscribeCalls).toBe(1);
    expect(mobile.view().connectedDevices).toEqual([]);
    unsubscribe();
  });

  it("waits for an OpenRTC host route before the workspace is current", async () => {
    controlPlaneHarness.hostDevices = [];
    const mobile = new MobileBrowserMeshChat({
      apiKey: "pk",
      auth,
      principalId,
      deviceId: "phone",
      displayName: "Phone",
      deviceEnrollmentPersistence: pairedPersistence(),
    });
    await mobile.start();
    const plane = controlPlaneHarness.instances.at(-1)!;
    expect(plane.workspaceEnvelopes).toEqual([]);
    expect(mobile.view().workspaceStatus).toBe("offline");

    const host = {
      ...plane.snapshot().localDevice,
      deviceId: "desktop",
      capabilities: [
        ...plane.snapshot().localDevice.capabilities,
        { ...plane.snapshot().localDevice.capabilities[0], id: "assistant.conversation.v1" },
      ],
    };
    plane.emit({
      ...plane.snapshot(),
      connectedDevices: [host],
      conversationHosts: [host],
    });
    await vi.waitFor(() => expect(mobile.view().workspaceStatus).toBe("current"));
    await mobile.stop();
  });

  it("stops the facade after a snapshot subscription failure and can retry", async () => {
    const mobile = new MobileBrowserMeshChat({
      apiKey: "pk",
      auth,
      principalId,
      deviceId: "phone",
      displayName: "Phone",
      deviceEnrollmentPersistence: pairedPersistence(),
    });
    const plane = controlPlaneHarness.instances.at(-1)!;
    plane.nextSnapshotError = new Error("snapshot failed");
    await expect(mobile.start()).rejects.toThrow("snapshot failed");
    expect(plane.stopCalls).toBe(1);
    await mobile.start();
    expect(plane.startCalls).toBe(2);
    expect(plane.subscribeCalls).toBe(2);
  });

  it("renders a conversation-first shell without model or provider installation", async () => {
    const ui = await readFile(join(process.cwd(), "src", "MobileApp.tsx"), "utf8");
    const meshChat = await readFile(join(process.cwd(), "src", "browserMeshChat.ts"), "utf8");
    expect(ui).toContain("ConversationHeader");
    expect(ui).toContain("BeautifulMessage");
    expect(ui).toContain("IceCreamHarness");
    expect(ui).toContain("MobileMemorySheet");
    expect(ui).toContain("Search memories");
    expect(ui).toContain("createMobileBrowserMeshChatFromEnv");
    expect(meshChat).toContain("sendConversationWorkspaceEnvelope");
    expect(meshChat).toContain("requestAssistantMemory");
    expect(meshChat).toContain("assistant.conversation.v1");
    expect(meshChat).not.toContain("assistant.llm.chat");
    expect(meshChat).not.toContain("probeSkillsList");
    expect(ui).not.toContain("automation");
  });

  it("keeps raw OpenRTC package wiring out of mobile app source", async () => {
    const sources = await readSourceTree(join(process.cwd(), "src"));
    expect(sources).not.toMatch(/from\s+["']openrtc(?:\/[^"']*)?["']/);
    expect(sources).not.toMatch(/from\s+["']openrtc-tauri["']/);
    expect(sources).not.toContain("new BrowserOpenRtcControlPlane");
  });
});

async function readSourceTree(directory: string): Promise<string> {
  const chunks: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) chunks.push(await readSourceTree(path));
    else if (/\.(?:ts|tsx)$/.test(entry.name)) chunks.push(await readFile(path, "utf8"));
  }
  return chunks.join("\n");
}

function instantWorkspaceHarness(): HarnessAdapter {
  const sessions = new Set<string>();
  return {
    metadata: {
      id: "hermes-mobile-workspace-test",
      name: "Hermes mobile workspace test",
      version: "1",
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
    },
    doctor: async () => ({ ready: true, installed: true, message: "ready", missingSetup: [] }),
    diagnostics: async () => ({ healthy: true, running: true, recoverable: true, details: {} }),
    async *install(): AsyncIterable<HarnessEvent> {},
    start: async () => undefined,
    recover: async () => undefined,
    configureToolBroker: async () => undefined,
    listSessions: async () => [...sessions].map((sessionId) => ({ sessionId })),
    createSession: async () => {
      const sessionId = `session-${sessions.size + 1}`;
      sessions.add(sessionId);
      return sessionId;
    },
    loadSession: async (sessionId) => ({ sessionId }),
    async *prompt(sessionId, input): AsyncIterable<HarnessEvent> {
      yield {
        kind: "complete",
        sessionId,
        requestId: input.requestId,
        text: `reply:${input.text}`,
      };
    },
    cancel: async () => undefined,
    respondToPermission: async () => undefined,
    stop: async () => undefined,
  };
}
