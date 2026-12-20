// @vitest-environment happy-dom

import { beforeEach, describe, expect, it, vi } from "vitest";

const harness = vi.hoisted(() => ({
  configs: [] as Array<{ enableToolResultImages?: boolean; onTrace?: (event: unknown) => void; deviceStartupPolicy?: unknown; approvedConversationPeerDeviceId?: string; capabilities: unknown[]; onConversationMessage?: (message: unknown) => Promise<void> | void }>,
  instances: [] as FakePlane[]
}));

class FakePlane {
  startCalls = 0;
  stopCalls = 0;
  announceCalls = 0;
  announced: unknown[][] = [];
  nextStartError?: Error;
  private listeners = new Set<() => void>();
  private value = snapshot([]);
  getSnapshot = () => this.value;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  async start() {
    this.startCalls += 1;
    if (this.nextStartError) {
      const error = this.nextStartError;
      this.nextStartError = undefined;
      throw error;
    }
  }
  async stop() {
    this.stopCalls += 1;
    this.value = snapshot([]);
    this.emit();
  }
  async announce(capabilities: unknown[]) {
    this.announceCalls += 1;
    this.announced.push(capabilities);
  }
  async updateAuth() {}
  setConnected(ids: string[]) {
    this.value = snapshot(ids);
    this.emit();
  }
  private emit() {
    for (const listener of this.listeners) listener();
  }
}

vi.mock("@assistant/core/browser", () => ({
  createBrowserCapability: vi.fn((params) => ({
    ...params,
    permissions: params.permissions ?? ["read"],
    risk: "low",
    inputSchema: {},
    policy: "allow",
    staleAfterMs: 120_000,
    observedAt: "2026-07-23T00:00:00.000Z"
  })),
  createAssistantBrowserOpenRtcControlPlane: vi.fn((config) => {
    harness.configs.push(config);
    const plane = new FakePlane();
    harness.instances.push(plane);
    return plane;
  }),
  assistantBrowserOpenRtcConfigFromEnv: vi.fn(() => ({
    apiKey: "pk_test",
    deviceId: "desktop",
    displayName: "Desktop"
  }))
}));

import { DesktopMeshHost, createDesktopMeshHostFromEnv, desktopDisplayName } from "../src/meshHost.js";

describe("DesktopMeshHost Fabric boundary", () => {
  beforeEach(() => {
    harness.configs.length = 0;
    harness.instances.length = 0;
  });

  it("passes an exact receiver boundary to the shared plane while baseline stays unspecified", async () => {
    const baseline = createDesktopMeshHostFromEnv("unused-model")!;
    expect(harness.configs[0]).not.toHaveProperty("deviceStartupPolicy");
    expect(harness.configs[0]).not.toHaveProperty("approvedConversationPeerDeviceId");
    expect(harness.configs[0].enableToolResultImages).toBe(true);
    const policy = { deviceStartupPolicy: { autoConnect: "none" as const, maxPeers: 1 }, approvedConversationPeerDeviceId: "synthetic-qa-receiver" };
    const scoped = createDesktopMeshHostFromEnv("unused-model", policy)!;
    expect(harness.configs[1]).toMatchObject(policy);
    expect(harness.configs[1].enableToolResultImages).toBe(false);
    await baseline.stop(); await scoped.stop();
  });

  it("registers the OS computer name instead of the generic Desktop default", async () => {
    const host = createDesktopMeshHostFromEnv("m", {}, "durable-id", undefined, undefined, "Morgan's MacBook Pro")!;
    expect(harness.configs[0].displayName).toBe("Morgan's MacBook Pro");
    expect(harness.configs[0].deviceId).toBe("durable-id");
    await host.stop();
  });

  it("falls back to the configured name when the OS name is unavailable", async () => {
    const host = createDesktopMeshHostFromEnv("m", {}, undefined, undefined, undefined, undefined)!;
    expect(harness.configs[0].displayName).toBe("Desktop");
    await host.stop();
  });

  it("re-sends the current OS name on every new host so old Desktop rows are renamed", async () => {
    const first = createDesktopMeshHostFromEnv("m", {}, "same-id", undefined, undefined, "Morgan-Pro")!;
    const second = createDesktopMeshHostFromEnv("m", {}, "same-id", undefined, undefined, "Morgan-Pro")!;
    expect(harness.configs.map((config) => config.displayName)).toEqual(["Morgan-Pro", "Morgan-Pro"]);
    await first.stop(); await second.stop();
  });

  it("keeps an explicit VITE_OPENRTC_DEVICE_NAME override", async () => {
    vi.stubEnv("VITE_OPENRTC_DEVICE_NAME", "Lab Box");
    try {
      expect(desktopDisplayName("Lab Box", "Morgan-Pro")).toBe("Lab Box");
    } finally { vi.unstubAllEnvs(); }
    expect(desktopDisplayName("Desktop", "  ")).toBe("Desktop");
  });

  it("isolates optional trace observers without adding a route owner", async () => {
    const observer = vi.fn(() => { throw new Error("synthetic observer failure"); });
    const host = createDesktopMeshHostFromEnv("unused-model", { onControlPlaneTrace: observer })!;
    const event = { kind: "native-public-connection-unresolved", deviceId: "sender" };
    expect(() => harness.configs[0].onTrace?.(event)).not.toThrow();
    expect(observer).toHaveBeenCalledExactlyOnceWith(event);
    await host.stop();
  });

  it("includes saved inference consent in the initial profile without another announcement", async () => {
    const host = createDesktopMeshHostFromEnv("unused", { inferenceHostEnabled: true })!;
    await host.start();
    expect(harness.configs[0].capabilities).toContainEqual(expect.objectContaining({
      id: "assistant.inference.v1", kind: "host",
    }));
    await host.setInferenceHostAvailable(true);
    expect(harness.instances[0].announceCalls).toBe(0);
    await host.setInferenceHostAvailable(false);
    expect(harness.instances[0].announced.at(-1)).toEqual([expect.objectContaining({ id: "assistant.conversation.v1" })]);
    await host.stop();
  });

  it("publishes the conversation role and adds harness management only once it can answer", async () => {
    const host = createDesktopMeshHostFromEnv("qwen3.5:2b")!;
    const conversation = expect.objectContaining({ id: "assistant.conversation.v1", kind: "host", source: "assistant-desktop" });
    const management = expect.objectContaining({ id: "assistant.harness.v1", kind: "host", source: "assistant-desktop" });
    const inference = expect.objectContaining({ id: "assistant.inference.v1", kind: "host", source: "assistant-desktop" });
    expect(harness.configs[0].capabilities).toEqual([conversation]);
    expect(harness.configs[0]).not.toHaveProperty("onToolCall");
    expect(harness.configs[0].onInferenceMessage).toEqual(expect.any(Function));
    const plane = harness.instances[0];
    await host.setHarnessHostAvailable(true);
    await host.setHarnessHostAvailable(true);
    expect(plane.announced).toEqual([[conversation, management]]);
    await host.setHarnessHostAvailable(false);
    expect(plane.announced.at(-1)).toEqual([conversation]);
    await host.setInferenceHostAvailable(true);
    expect(plane.announced.at(-1)).toEqual([conversation, inference]);
    expect(plane.announceCalls).toBe(3);
    await host.stop();
  });

  it("keeps start and stop idempotent around the OpenRTC lifecycle owner", async () => {
    const host = createDesktopMeshHostFromEnv("qwen3.5:2b")!;
    const plane = harness.instances[0];
    await Promise.all([host.start(), host.start()]);
    expect(plane.startCalls).toBe(1);
    await host.stop();
    expect(plane.stopCalls).toBe(1);
  });

  it("projects OpenRTC snapshots through a quiet external store", async () => {
    const host = createDesktopMeshHostFromEnv("qwen3.5:2b")!;
    const listener = vi.fn();
    const unsubscribe = host.subscribe(listener);
    await host.start();
    harness.instances[0].setConnected(["mobile"]);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(host.getSnapshot().connectedDevices.map((device) => device.deviceId)).toEqual(["mobile"]);
    unsubscribe();
    harness.instances[0].setConnected(["other"]);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("does not re-announce model or harness readiness as capabilities", async () => {
    const host = createDesktopMeshHostFromEnv("qwen3.5:2b")!;
    await host.start();
    host.setModel("qwen3.6:27b", { llmReady: true, hermesReady: true });
    await Promise.resolve();
    expect(harness.instances[0].announceCalls).toBe(0);
  });

  it("stops after failed startup and remains retryable", async () => {
    const host = new DesktopMeshHost({
      apiKey: "pk",
      principalId: "test-user",
      auth: { getAssertion: async () => "test-assertion" },
      deviceId: "desktop",
      displayName: "Desktop",
    }, "model");
    const plane = harness.instances.at(-1)!;
    plane.nextStartError = new Error("start failed");
    await expect(host.start()).rejects.toThrow("start failed");
    expect(plane.stopCalls).toBe(1);
    await expect(host.start()).resolves.toBeUndefined();
    expect(plane.startCalls).toBe(2);
  });
});

function snapshot(connectedIds: string[]) {
  const device = (deviceId: string) => ({
    deviceId,
    displayName: deviceId,
    platform: "browser" as const,
    arch: "test",
    hostname: deviceId,
    trust: "paired" as const,
    lastSeenAt: "2026-07-16T00:00:00.000Z",
    capabilities: []
  });
  return {
    localDevice: device("desktop"),
    connectedDevices: connectedIds.map(device),
    llmDevices: []
  };
}
