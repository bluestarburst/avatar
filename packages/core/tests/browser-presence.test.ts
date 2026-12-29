import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  ASSISTANT_CONVERSATION_CHANNEL_ID,
  assistantBrowserOpenRtcConfigFromEnv,
  assistantUserScopedOpenRtcOptions,
  browserOpenRtcConfigFromEnv,
  controllerDeviceName,
  createAssistantBrowserOpenRtcControlPlaneFromEnv,
  createBrowserCapability,
  createDeviceEnrollmentRequest,
  createDeviceEnrollmentResult,
  createDeviceSigningIdentity,
  isActiveRuntimeDevice,
  isFreshDeviceRecord,
} from "../src/browser.js";
import type { DeviceRecord } from "../src/types.js";

const testIdentity = {
  principalId: "scoped-user",
  auth: {
    providerId: "assistant-firebase",
    getAssertion: async () => "test-assertion",
  },
};

it.each([
  ["Mozilla/5.0 (iPhone; CPU iPhone OS 26_2 like Mac OS X) AppleWebKit/605.1.15", 5, "iPhone"],
  ["Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15", 5, "iPad"],
  ["Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15", 0, "Browser"],
  ["Mozilla/5.0 (Linux; Android 16; Pixel 10)", 5, "Android device"],
])("names the controller %s with %i touch points", (userAgent, maxTouchPoints, name) => {
  expect(controllerDeviceName({ userAgent, maxTouchPoints })).toBe(name);
});

describe("browser conversation presence", () => {
  const now = Date.parse("2026-07-23T12:00:00.000Z");

  it("uses OpenRTC liveness and bounded Assistant metadata freshness", () => {
    expect(isActiveRuntimeDevice({ online: true, expiresAt: now + 1_000 }, now)).toBe(true);
    expect(isActiveRuntimeDevice({ online: true, expiresAt: now - 1 }, now)).toBe(false);
    expect(isActiveRuntimeDevice({ online: false, expiresAt: now + 60_000 }, now)).toBe(false);
    expect(isActiveRuntimeDevice({ online: true, updatedAt: now - 30_000 }, now)).toBe(true);
    expect(isActiveRuntimeDevice({ online: true, lastSeenAt: now - 180_000 }, now)).toBe(false);

    expect(isFreshDeviceRecord(deviceRecord("host", now - 10_000), now)).toBe(true);
    expect(isFreshDeviceRecord(deviceRecord("host", now - 180_000), now)).toBe(false);
  });

  it("retains native presence without presenting an unsettled route as connected", () => {
    const observedAt = Date.now();
    const plane = createAssistantBrowserOpenRtcControlPlaneFromEnv({
      ...testIdentity,
      role: "desktop",
      env: { VITE_OPENRTC_API_KEY: "pk_test_assistant" },
      storage: memoryStorage(),
    }) as any;
    const mobile = deviceRecord("mobile", observedAt);
    const offline = deviceRecord("laptop", observedAt - 180_000);

    plane.applyRuntimeDevices([{
      ...runtimeDevice(mobile),
      deviceId: "mobile-local-id",
      online: false,
      presenceStatus: "online",
      presenceUpdatedAt: observedAt,
      presenceExpiresAt: observedAt + 30_000,
    }, {
      ...runtimeDevice(offline),
      deviceId: "laptop-local-id",
      online: false,
      presenceStatus: "offline",
    }]);

    const snapshot = plane.getSnapshot();
    expect(snapshot.connectedDevices).toEqual([]);
    expect(snapshot.accountDevices).toEqual([
      expect.objectContaining({ deviceId: "laptop", openRtcDeviceId: "laptop-local-id", online: false }),
      expect.objectContaining({ deviceId: "mobile", openRtcDeviceId: "mobile-local-id", online: true }),
    ]);
  });

  it("keeps an OpenRTC settled route usable after its presence timestamp ages", async () => {
    const observedAt = Date.now() - 180_000;
    const plane = createAssistantBrowserOpenRtcControlPlaneFromEnv({
      ...testIdentity,
      role: "mobile",
      env: { VITE_OPENRTC_API_KEY: "pk_test_assistant" },
      storage: memoryStorage(),
    }) as any;
    const host = deviceRecord("host", observedAt);
    plane.applyRuntimeDevices([{
      ...runtimeDevice(host),
      online: false,
      presenceStatus: "offline",
      presenceUpdatedAt: observedAt,
      presenceExpiresAt: observedAt + 30_000,
      connectable: false,
      connectionStatus: "connected",
      settledReady: true,
      readinessState: "routable",
    }]);

    expect(plane.getSnapshot().conversationHosts.map((device: DeviceRecord) => device.deviceId)).toEqual(["host"]);
    await expect(plane.waitForConversationTarget("host", 200)).resolves.toBeUndefined();
  });

  it("waits for the public native capability connection before exposing a host", async () => {
    vi.stubGlobal("window", { __TAURI_INTERNALS__: {} });
    try {
      const plane = createAssistantBrowserOpenRtcControlPlaneFromEnv({
        ...testIdentity,
        role: "mobile",
        env: { VITE_OPENRTC_API_KEY: "pk_test_assistant" },
        storage: memoryStorage(),
      }) as any;
      const host = deviceRecord("host", Date.now());
      plane.applyRuntimeDevices([{
        ...runtimeDevice(host),
        presenceStatus: "online",
        connectionStatus: "connected",
        settledReady: true,
        readinessState: "routable",
        peerId: "device-uuid-host",
      }]);
      expect(plane.getSnapshot().conversationHosts).toEqual([]);
      expect(plane.getSnapshot().conversationHostCandidates?.map((device: DeviceRecord) => device.deviceId))
        .toEqual(["host"]);
      const ready = plane.waitForConversationTarget("host", 200);
      const connection = { peerId: "node-host" };
      plane.client = { resolveStreamPeer: vi.fn().mockResolvedValue({ deviceId: "host" }) };
      plane.screenConnections.set(connection.peerId, connection);
      plane.resolvePublicConnection(connection);
      await expect(ready).resolves.toBeUndefined();
      expect(plane.client.resolveStreamPeer).toHaveBeenCalledWith("node-host");
      expect(plane.getSnapshot().conversationHosts.map((device: DeviceRecord) => device.deviceId)).toEqual(["host"]);
      expect(plane.getSnapshot().conversationHostCandidates?.map((device: DeviceRecord) => device.deviceId))
        .toEqual(["host"]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("lists a dialable native host while its transport and public connection are settling", async () => {
    vi.stubGlobal("window", { __TAURI_INTERNALS__: {} });
    try {
      const plane = createAssistantBrowserOpenRtcControlPlaneFromEnv({
        ...testIdentity,
        role: "desktop",
        env: { VITE_OPENRTC_API_KEY: "pk_test_assistant" },
        storage: memoryStorage(),
      }) as any;
      const host = deviceRecord("desktop-host", Date.now());
      plane.applyRuntimeDevices([{
        ...runtimeDevice(host),
        presenceStatus: "online",
        connectable: true,
        connectionStatus: "connecting",
        settledReady: false,
        readinessState: "settling",
        peerId: "device-uuid-desktop-host",
      }]);
      const snapshot = plane.getSnapshot();
      expect(snapshot.conversationHosts).toEqual([]);
      expect(snapshot.connectedDevices).toEqual([]);
      expect(snapshot.conversationHostCandidates?.map((device: DeviceRecord) => device.deviceId))
        .toEqual(["desktop-host"]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("centralizes Vite env wiring without accepting the retired shared control secret", () => {
    const storage = memoryStorage();
    const first = browserOpenRtcConfigFromEnv({
      env: {
        VITE_OPENRTC_API_KEY: "pk_test_assistant",
        VITE_OPENRTC_SPACE_KEY: "assistant-space",
        VITE_OPENRTC_ASSISTANT_CONTROL_SECRET: "must-be-ignored",
        VITE_OPENRTC_RUNTIME: "browser",
      },
      storage,
      deviceIdStorageKey: "assistant.device",
      deviceIdPrefix: "phone",
      defaultDisplayName: "Phone",
    });
    const second = browserOpenRtcConfigFromEnv({
      env: { VITE_OPENRTC_API_KEY: "pk_test_assistant" },
      storage,
      deviceIdStorageKey: "assistant.device",
      deviceIdPrefix: "phone",
      defaultDisplayName: "Phone",
    });

    expect(first).toEqual({
      apiKey: "pk_test_assistant",
      runtime: "browser",
      deviceId: expect.stringMatching(/^phone-/),
      displayName: "Phone",
    });
    expect(second?.deviceId).toBe(first?.deviceId);
    expect(first).not.toHaveProperty("controlSecret");
  });

  it("keeps desktop and mobile defaults behind the role-based helper", () => {
    const storage = memoryStorage();
    const desktop = assistantBrowserOpenRtcConfigFromEnv({
      ...testIdentity,
      role: "desktop",
      env: { VITE_OPENRTC_API_KEY: "pk_test_assistant" },
      storage,
    });
    const mobile = assistantBrowserOpenRtcConfigFromEnv({
      ...testIdentity,
      role: "mobile",
      env: { VITE_OPENRTC_API_KEY: "pk_test_assistant" },
      storage,
    });

    expect(desktop).toMatchObject({ displayName: "Desktop" });
    expect(desktop).not.toHaveProperty("spaceKey");
    expect(desktop?.deviceId).toMatch(/^desktop-/);
    expect(mobile).toMatchObject({ displayName: "Browser" });
    expect(mobile).not.toHaveProperty("spaceKey");
    expect(mobile?.deviceId).toMatch(/^mobile-/);
  });

  it("opts into persistent device keys for retained Assistant enrollment", () => {
    const config = {
      apiKey: "pk_test_assistant",
      auth: testIdentity.auth,
      deviceId: "desktop-1",
      displayName: "Desktop",
    };
    expect(assistantUserScopedOpenRtcOptions(config)).toMatchObject({
      apiKey: "pk_test_assistant",
      auth: testIdentity.auth,
      trust: { browserPersistence: "persistent" },
      transports: {
        iroh: true,
        webrtc: true,
        moq: false,
      },
    });
    expect(assistantUserScopedOpenRtcOptions(config)).not.toHaveProperty("spaceKey");
    expect(assistantUserScopedOpenRtcOptions(config)).not.toHaveProperty("spaceTokenProvider");
  });

  it("projects only the named conversation host capability from OpenRTC presence", () => {
    const traces: Array<{ kind: string; runtimeDevices?: Array<{
      assistantDeviceId: string | null;
      assistantCapabilityIds: string[];
    }> }> = [];
    const plane = createAssistantBrowserOpenRtcControlPlaneFromEnv({
      ...testIdentity,
      role: "mobile",
      env: { VITE_OPENRTC_API_KEY: "pk_test_assistant" },
      storage: memoryStorage(),
      onTrace: (event) => traces.push(event),
      capabilities: [createBrowserCapability({
        id: "assistant.mobile.presence",
        label: "Mobile presence",
        kind: "client",
      })],
    }) as any;
    const host = deviceRecord("host", Date.now());
    const provider = {
      ...deviceRecord("provider", Date.now()),
      capabilities: [createBrowserCapability({
        id: "fabric.capability.v1",
        label: "Fabric provider",
        kind: "host",
      })],
    };
    plane.applyRuntimeDevices([
      runtimeDevice(host),
      runtimeDevice(provider),
    ]);

    const snapshot = plane.getSnapshot();
    expect(snapshot.connectedDevices.map((device: DeviceRecord) => device.deviceId)).toEqual(["host", "provider"]);
    expect(snapshot.conversationHosts.map((device: DeviceRecord) => device.deviceId)).toEqual(["host"]);
    expect(snapshot.llmDevices.map((device: DeviceRecord) => device.deviceId)).toEqual(["host"]);
    expect(traces.at(-1)).toMatchObject({
      kind: "runtime-device-snapshot",
      runtimeDevices: [
        {
          assistantDeviceId: "host",
          assistantCapabilityIds: [ASSISTANT_CONVERSATION_CHANNEL_ID],
        },
        {
          assistantDeviceId: "provider",
          assistantCapabilityIds: ["fabric.capability.v1"],
        },
      ],
    });
  });

  it("keeps every online Hermes host discoverable without treating controller devices as hosts", () => {
    const plane = createAssistantBrowserOpenRtcControlPlaneFromEnv({
      ...testIdentity,
      role: "mobile",
      env: { VITE_OPENRTC_API_KEY: "pk_test_assistant" },
      storage: memoryStorage(),
    }) as any;
    const observedAt = Date.now();
    const firstHost = deviceRecord("host-a", observedAt);
    const secondHost = deviceRecord("host-b", observedAt);
    const controller = {
      ...deviceRecord("controller", observedAt),
      capabilities: [createBrowserCapability({
        id: "assistant.mobile.presence",
        label: "Controller",
        kind: "client",
      })],
    };
    plane.applyRuntimeDevices([
      runtimeDevice(firstHost),
      runtimeDevice(controller),
      runtimeDevice(secondHost),
    ]);

    expect(plane.getSnapshot().conversationHosts.map((device: DeviceRecord) => device.deviceId))
      .toEqual(["host-a", "host-b"]);
    expect(plane.getSnapshot().connectedDevices).toHaveLength(3);
  });

  it("deduplicates a durable Assistant identity projected through a native runtime id", () => {
    const plane = createAssistantBrowserOpenRtcControlPlaneFromEnv({
      ...testIdentity,
      role: "mobile",
      env: { VITE_OPENRTC_API_KEY: "pk_test_assistant" },
      storage: memoryStorage(),
    }) as any;
    const host = deviceRecord("host", Date.now());
    plane.announcedDevices.set("host", host);
    plane.applyRuntimeDevices([{
      ...runtimeDevice(host),
      deviceId: "native-runtime-id",
    }]);

    expect(plane.getSnapshot().conversationHosts.map((device: DeviceRecord) => device.deviceId)).toEqual(["host"]);
  });

  it("does not project the local Assistant identity as a remote native host", () => {
    const plane = createAssistantBrowserOpenRtcControlPlaneFromEnv({
      ...testIdentity,
      role: "desktop",
      env: { VITE_OPENRTC_API_KEY: "pk_test_assistant" },
      storage: memoryStorage(),
    }) as any;
    const local = deviceRecord(plane.deviceId, Date.now());

    plane.applyRuntimeDevices([{
      ...runtimeDevice(local),
      deviceId: "native-runtime-id",
    }]);

    expect(plane.getSnapshot().connectedDevices).toEqual([]);
    expect(plane.getSnapshot().conversationHosts).toEqual([]);
  });

  it("updates native presence metadata through the runtime-owned device id", async () => {
    const plane = createAssistantBrowserOpenRtcControlPlaneFromEnv({
      ...testIdentity,
      role: "mobile",
      env: { VITE_OPENRTC_API_KEY: "pk_test_assistant" },
      storage: memoryStorage(),
    }) as any;
    const update = vi.fn().mockResolvedValue(undefined);
    plane.client = { devices: { update } };
    plane.started = true;
    plane.deviceHandle = { localId: vi.fn().mockResolvedValue("native-runtime-id") };

    await plane.announce();

    expect(update).toHaveBeenCalledWith("native-runtime-id", expect.objectContaining({
      deviceName: "Browser",
    }));
    expect(JSON.parse(update.mock.calls[0]![1].metadata).assistantDevice.deviceId).toMatch(/^mobile-/);
  });

  it("fails advertisement when native Assistant metadata is not published", async () => {
    const plane = createAssistantBrowserOpenRtcControlPlaneFromEnv({
      ...testIdentity,
      role: "desktop",
      env: { VITE_OPENRTC_API_KEY: "pk_test_assistant" },
      storage: memoryStorage(),
    }) as any;
    plane.client = {
      devices: {
        update: vi.fn().mockRejectedValue(new Error("metadata publication failed")),
      },
    };
    plane.started = true;
    plane.managedSession = {
      device: { deviceId: "native-runtime-id" },
      stop: vi.fn(),
    };

    await expect(plane.announce()).rejects.toThrow("metadata publication failed");
  });

  it("does not let a cached conversation link mask an authoritative offline route", () => {
    const plane = createAssistantBrowserOpenRtcControlPlaneFromEnv({
      ...testIdentity,
      role: "mobile",
      env: { VITE_OPENRTC_API_KEY: "pk_test_assistant" },
      storage: memoryStorage(),
    }) as any;
    const host = deviceRecord("host", Date.now());
    plane.applyRuntimeDevices([runtimeDevice(host)]);
    plane.announcedDevices.set("host", host);
    const close = vi.fn().mockResolvedValue(undefined);
    const link = {
      deviceId: "host",
      routeKey: "host\u0000ticket-host",
      alive: true,
      close,
    };
    plane.conversationLinks.set("host", link);

    plane.applyRuntimeDevices([]);
    expect(plane.getSnapshot().conversationHosts).toEqual([]);
    expect(link.alive).toBe(false);
    expect(close).toHaveBeenCalledOnce();
    expect(plane.conversationLinks.has("host")).toBe(false);
  });

  it("retires a cached conversation link when the OpenRTC route ticket changes", () => {
    const plane = createAssistantBrowserOpenRtcControlPlaneFromEnv({
      ...testIdentity,
      role: "mobile",
      env: { VITE_OPENRTC_API_KEY: "pk_test_assistant" },
      storage: memoryStorage(),
    }) as any;
    const host = deviceRecord("host", Date.now());
    plane.applyRuntimeDevices([runtimeDevice(host)]);
    const close = vi.fn().mockResolvedValue(undefined);
    const link = {
      deviceId: "host",
      routeKey: "host\u0000ticket-host",
      alive: true,
      close,
    };
    plane.conversationLinks.set("host", link);

    plane.applyRuntimeDevices([{
      ...runtimeDevice(host),
      ticket: "replacement-ticket",
    }]);

    expect(link.alive).toBe(false);
    expect(close).toHaveBeenCalledOnce();
    expect(plane.conversationLinks.has("host")).toBe(false);
  });

  it("promotes the newest proven incoming conversation stream and rejects stale traffic", async () => {
    const received = vi.fn();
    const plane = createAssistantBrowserOpenRtcControlPlaneFromEnv({
      ...testIdentity,
      role: "mobile",
      env: { VITE_OPENRTC_API_KEY: "pk_test_assistant" },
      storage: memoryStorage(),
      onConversationMessage: received,
    }) as any;
    const host = deviceRecord("host", Date.now());
    plane.applyRuntimeDevices([runtimeDevice(host)]);
    const first = {
      deviceId: "host",
      routeKey: "host\u0000ticket-host",
      generation: 1,
      alive: true,
      close: vi.fn().mockResolvedValue(undefined),
    };
    const replacement = {
      deviceId: "host",
      routeKey: "host\u0000ticket-host",
      generation: 2,
      alive: true,
      close: vi.fn().mockResolvedValue(undefined),
    };
    const message = {
      type: "device_enrollment_result",
      payload: {
        senderDeviceId: "host",
        targetDeviceId: plane.deviceId,
        result: { payload: "signed", signature: "signed" },
      },
    };

    await plane.deliverConversationMessage(message, first);
    await plane.deliverConversationMessage(message, replacement);
    await plane.deliverConversationMessage(message, first);

    expect(plane.conversationLinks.get("host")).toBe(replacement);
    expect(first.alive).toBe(false);
    expect(first.close).toHaveBeenCalledOnce();
    expect(received).toHaveBeenCalledTimes(2);
  });

  it("contains an expected incoming stream disconnect at the channel boundary", async () => {
    const traces: Array<{ kind: string; error?: string }> = [];
    const plane = createAssistantBrowserOpenRtcControlPlaneFromEnv({
      ...testIdentity,
      role: "mobile",
      env: { VITE_OPENRTC_API_KEY: "pk_test_assistant" },
      storage: memoryStorage(),
      onTrace: (event) => traces.push(event),
    }) as any;
    const host = deviceRecord("host", Date.now());
    plane.applyRuntimeDevices([runtimeDevice(host)]);
    const connectionLost = new Error("connection lost");
    const incoming = {
      remoteNodeId: "host-node",
      stream: {
        send: new WritableStream<Uint8Array>(),
        recv: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.error(connectionLost);
          },
        }),
      },
    };

    await expect(plane.acceptIncomingConversationLink(incoming, {
      resolveStreamPeer: vi.fn().mockResolvedValue({ deviceId: "host" }),
    })).resolves.toBeUndefined();

    expect(traces).toContainEqual(expect.objectContaining({
      kind: "conversation-stream-closed",
      error: "connection lost",
    }));
    expect(plane.conversationLinks.has("host")).toBe(false);
  });

  it("rejects a frame whose sender differs from the OpenRTC-admitted stream device", async () => {
    const received = vi.fn();
    const plane = createAssistantBrowserOpenRtcControlPlaneFromEnv({
      ...testIdentity,
      role: "desktop",
      env: { VITE_OPENRTC_API_KEY: "pk_test_assistant" },
      storage: memoryStorage(),
      onConversationMessage: received,
    }) as any;
    const link = {
      deviceId: "admitted-mobile",
      routeKey: "runtime-mobile\u0000ticket-mobile",
      generation: 1,
      alive: true,
      close: vi.fn().mockResolvedValue(undefined),
    };

    await plane.deliverConversationMessage({
      type: "device_enrollment_request",
      payload: {
        senderDeviceId: "spoofed-mobile",
        targetDeviceId: plane.deviceId,
        request: { payload: "signed", signature: "signed" },
      },
    }, link);

    expect(received).not.toHaveBeenCalled();
    expect(plane.conversationLinks.size).toBe(0);
  });

  it("waits for OpenRTC routability before admitting an Assistant channel dial", async () => {
    const plane = createAssistantBrowserOpenRtcControlPlaneFromEnv({
      ...testIdentity,
      role: "mobile",
      env: { VITE_OPENRTC_API_KEY: "pk_test_assistant" },
      storage: memoryStorage(),
    }) as any;
    const host = deviceRecord("host", Date.now());
    const discovered = {
      ...runtimeDevice(host),
      connectable: true,
      // A transport can report connected before reciprocal admission and
      // application crypto settle. That must not make the host sendable.
      connectionStatus: "connected",
      settledReady: false,
      readinessState: "admitting",
    };
    plane.applyRuntimeDevices([discovered]);
    expect(plane.getSnapshot().connectedDevices).toEqual([]);

    let settled = false;
    const ready = plane.waitForConversationTarget("host", 1_000).then(() => {
      settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe(false);

    plane.applyRuntimeDevices([{
      ...discovered,
      connectionStatus: "connected",
      settledReady: true,
      readinessState: "routable",
    }]);
    await expect(ready).resolves.toBeUndefined();
    expect(plane.getSnapshot().connectedDevices.map((device: DeviceRecord) => device.deviceId)).toEqual(["host"]);
  });

  it("cancels an OpenRTC readiness wait without leaving a polling loop", async () => {
    const plane = createAssistantBrowserOpenRtcControlPlaneFromEnv({
      ...testIdentity,
      role: "mobile",
      env: { VITE_OPENRTC_API_KEY: "pk_test_assistant" },
      storage: memoryStorage(),
    }) as any;
    const abort = new AbortController();
    const pending = plane.waitForConversationTarget("host", 10_000, abort.signal);
    abort.abort(new Error("request cancelled"));
    await expect(pending).rejects.toThrow("request cancelled");
    expect(plane.routeWaiters.size).toBe(0);

    const stopped = plane.waitForConversationTarget("host", 10_000);
    await plane.stop();
    await expect(stopped).rejects.toThrow("cancelled");
    expect(plane.routeWaiters.size).toBe(0);
  });

  it("does not let an incoming link bypass reciprocal OpenRTC routability", async () => {
    const plane = createAssistantBrowserOpenRtcControlPlaneFromEnv({
      ...testIdentity,
      role: "desktop",
      env: { VITE_OPENRTC_API_KEY: "pk_test_assistant" },
      storage: memoryStorage(),
    }) as any;
    const mobile = deviceRecord("mobile", Date.now());
    const admitting = {
      ...runtimeDevice(mobile),
      connectable: true,
      connectionStatus: "connecting",
      settledReady: false,
      readinessState: "settling",
    };
    plane.applyRuntimeDevices([admitting]);
    plane.started = true;
    plane.client = {};
    const send = vi.fn().mockResolvedValue(undefined);
    plane.conversationLinks.set("mobile", {
      deviceId: "mobile",
      routeKey: "mobile\u0000ticket-mobile",
      generation: 1,
      alive: true,
      send,
      close: vi.fn().mockResolvedValue(undefined),
    });

    const identity = await createDeviceSigningIdentity(plane.deviceId);
    const reply = plane.sendConversationDeviceEnrollmentResult({
      senderDeviceId: plane.deviceId,
      targetDeviceId: "mobile",
      result: await createDeviceEnrollmentResult(identity, {
        requestId: "request-1",
        targetDeviceId: "mobile",
        accepted: false,
        message: "not ready",
      }),
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(send).not.toHaveBeenCalled();

    plane.applyRuntimeDevices([{
      ...admitting,
      connectionStatus: "connected",
      settledReady: true,
      readinessState: "routable",
    }]);
    await expect(reply).resolves.toBeUndefined();
    expect(send).toHaveBeenCalledOnce();
  });

  it("proves bilateral payload delivery across an authoritative offline and new route generation", async () => {
    const desktopMessages: unknown[] = [];
    const mobileMessages: unknown[] = [];
    const desktop = createAssistantBrowserOpenRtcControlPlaneFromEnv({
      ...testIdentity,
      role: "desktop",
      env: { VITE_OPENRTC_API_KEY: "pk_test_assistant" },
      storage: memoryStorage(),
      onConversationMessage: (message) => desktopMessages.push(message),
    }) as any;
    const mobile = createAssistantBrowserOpenRtcControlPlaneFromEnv({
      ...testIdentity,
      role: "mobile",
      env: { VITE_OPENRTC_API_KEY: "pk_test_assistant" },
      storage: memoryStorage(),
      onConversationMessage: (message) => mobileMessages.push(message),
    }) as any;
    const desktopRecord = deviceRecord(desktop.deviceId, Date.now());
    const mobileRecord = {
      ...deviceRecord(mobile.deviceId, Date.now()),
      capabilities: [createBrowserCapability({
        id: "assistant.mobile.presence",
        label: "Mobile presence",
        kind: "client",
      })],
    };
    desktop.started = true;
    desktop.client = {};
    mobile.started = true;
    mobile.client = {};
    desktop.applyRuntimeDevices([runtimeDevice(mobileRecord)]);
    mobile.applyRuntimeDevices([runtimeDevice(desktopRecord)]);

    const installBilateralLinks = (generation: number, routeSuffix = "") => {
      const desktopIncoming = {
        deviceId: mobile.deviceId,
        routeKey: `${mobile.deviceId}\u0000ticket-${mobile.deviceId}${routeSuffix}`,
        generation,
        alive: true,
        send: vi.fn(),
        close: vi.fn().mockResolvedValue(undefined),
      };
      const mobileIncoming = {
        deviceId: desktop.deviceId,
        routeKey: `${desktop.deviceId}\u0000ticket-${desktop.deviceId}${routeSuffix}`,
        generation,
        alive: true,
        send: vi.fn(),
        close: vi.fn().mockResolvedValue(undefined),
      };
      desktopIncoming.send.mockImplementation((message) =>
        mobile.deliverConversationMessage(message, mobileIncoming)
      );
      mobileIncoming.send.mockImplementation((message) =>
        desktop.deliverConversationMessage(message, desktopIncoming)
      );
      desktop.conversationLinks.set(mobile.deviceId, desktopIncoming);
      mobile.conversationLinks.set(desktop.deviceId, mobileIncoming);
      return { desktopIncoming, mobileIncoming };
    };

    const firstLinks = installBilateralLinks(1);
    const mobileIdentity = await createDeviceSigningIdentity(mobile.deviceId);
    const desktopIdentity = await createDeviceSigningIdentity(desktop.deviceId);
    const firstRequest = {
      senderDeviceId: mobile.deviceId,
      targetDeviceId: desktop.deviceId,
      request: await createDeviceEnrollmentRequest(mobileIdentity, desktop.deviceId, {
        requestId: "request-before-reconnect",
      }),
    };
    await mobile.sendConversationDeviceEnrollmentRequest(firstRequest);
    expect(desktopMessages).toEqual([{
      type: "device_enrollment_request",
      payload: firstRequest,
    }]);

    const firstResult = {
      senderDeviceId: desktop.deviceId,
      targetDeviceId: mobile.deviceId,
      result: await createDeviceEnrollmentResult(desktopIdentity, {
        requestId: "request-before-reconnect",
        targetDeviceId: mobile.deviceId,
        accepted: false,
        message: "deterministic bilateral proof",
      }),
    };
    await desktop.sendConversationDeviceEnrollmentResult(firstResult);
    expect(mobileMessages).toEqual([{
      type: "device_enrollment_result",
      payload: firstResult,
    }]);

    mobile.applyRuntimeDevices([]);
    desktop.applyRuntimeDevices([]);
    expect(firstLinks.mobileIncoming.alive).toBe(false);
    expect(firstLinks.desktopIncoming.alive).toBe(false);
    await expect(mobile.sendConversationDeviceEnrollmentRequest(firstRequest))
      .rejects.toThrow("not currently routable");

    desktop.applyRuntimeDevices([{ ...runtimeDevice(mobileRecord), ticket: `ticket-${mobile.deviceId}-2` }]);
    mobile.applyRuntimeDevices([{ ...runtimeDevice(desktopRecord), ticket: `ticket-${desktop.deviceId}-2` }]);
    const secondLinks = installBilateralLinks(2, "-2");
    const secondRequest = {
      senderDeviceId: mobile.deviceId,
      targetDeviceId: desktop.deviceId,
      request: await createDeviceEnrollmentRequest(mobileIdentity, desktop.deviceId, {
        requestId: "request-after-reconnect",
      }),
    };
    await mobile.sendConversationDeviceEnrollmentRequest(secondRequest);
    expect(desktopMessages.at(-1)).toEqual({
      type: "device_enrollment_request",
      payload: secondRequest,
    });
    const secondResult = {
      senderDeviceId: desktop.deviceId,
      targetDeviceId: mobile.deviceId,
      result: await createDeviceEnrollmentResult(desktopIdentity, {
        requestId: "request-after-reconnect",
        targetDeviceId: mobile.deviceId,
        accepted: true,
        message: "new generation bilateral proof",
        enrollmentEpoch: "enrollment-after-reconnect",
        hostEpoch: "host-after-reconnect",
        workspaceProtocolVersions: ["1.5"],
      }),
    };
    await desktop.sendConversationDeviceEnrollmentResult(secondResult);
    expect(mobileMessages.at(-1)).toEqual({
      type: "device_enrollment_result",
      payload: secondResult,
    });
    expect(secondLinks.mobileIncoming.generation).toBeGreaterThan(
      firstLinks.mobileIncoming.generation,
    );
  });

  it("keeps the published native bridge and lets the web app supply its browser client", () => {
    const source = readFileSync(join(process.cwd(), "src", "browser.ts"), "utf8");

    // Native SDK + Tauri bridge load only when a Tauri shell starts, so the
    // hosted web graph is not forced to embed openrtc/native.
    expect(source).not.toMatch(/^import \{ createBridge \} from "openrtc-tauri\/ipc";/m);
    expect(source).not.toMatch(/^import \{ OpenRTC \} from "openrtc\/native";/m);
    expect(source).toContain('import("openrtc/native")');
    expect(source).toContain('import("openrtc-tauri/ipc")');
    expect(source).toContain("OpenRTC(options, createBridge())");
    expect(source).toContain("clientFactory(options)");
    expect(source).toContain("createBridge()");
    expect(source).not.toContain("fallbackToBareCommands");
    expect(source).toContain("ASSISTANT_CONVERSATION_CHANNEL_DESCRIPTOR");
    expect(source).toContain('"conversation-stream-closed"');
    expect(source).toContain('"conversation-handler-rejected"');
    expect(source).not.toContain("ASSISTANT_CONTROL_CHANNEL");
    expect(source).not.toContain("callToolAndWait");
    expect(source).not.toContain("tool.call");
    expect(source).not.toContain("controlSecret");
    expect(source).toContain("rootClient.devices.start({");
    expect(source).toContain('autoConnect: "online"');
    expect(source).toContain("runtimeFromCapability(deviceHandle)");
    expect(source).toContain("async updateAuth(auth: AuthProvider, principalId: string)");
    expect(source).not.toContain("setAuthContext");
    expect(source).not.toContain("nativeTrustTokenProvider");
    expect(source).not.toContain("createPublicSpaceTokenProvider");
    expect(source).not.toContain('discoveryMode: "space"');
    expect(source).not.toContain('authMode: "anonymous"');
  });
});

function memoryStorage(): Pick<Storage, "getItem" | "setItem"> {
  const entries = new Map<string, string>();
  return {
    getItem: (key) => entries.get(key) ?? null,
    setItem: (key, value) => {
      entries.set(key, value);
    },
  };
}

function deviceRecord(deviceId: string, seenAt: number): DeviceRecord {
  const observedAt = new Date(seenAt).toISOString();
  return {
    deviceId,
    displayName: deviceId,
    platform: "browser",
    arch: "unknown",
    hostname: "test",
    trust: "paired",
    lastSeenAt: observedAt,
    capabilities: [createBrowserCapability({
      id: ASSISTANT_CONVERSATION_CHANNEL_ID,
      label: "Assistant conversation host",
      kind: "host",
      source: "test",
    })].map((capability) => ({ ...capability, observedAt })),
  };
}

function runtimeDevice(device: DeviceRecord) {
  return {
    deviceId: device.deviceId,
    deviceName: device.displayName,
    platformType: device.platform,
    online: true,
    lastSeenAt: device.lastSeenAt,
    ticket: `ticket-${device.deviceId}`,
    metadata: JSON.stringify({ assistantDevice: device }),
  };
}
