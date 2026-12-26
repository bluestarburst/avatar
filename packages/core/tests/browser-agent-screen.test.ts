import { describe, expect, it, vi } from "vitest";
import {
  createAssistantBrowserOpenRtcControlPlane,
  type AgentScreenFrame,
} from "../src/browser.js";

const frame: AgentScreenFrame = {
  conversationId: "conversation-1",
  runId: "run-1",
  captureId: "computer_use_0123456789abcdef0123456789abcdef.png",
  dataUrl: "data:image/png;base64,aGVsbG8=",
};

function runtimeDevice(runtimeId: string, assistantId: string) {
  const observedAt = new Date().toISOString();
  return {
    deviceId: runtimeId,
    deviceName: assistantId,
    online: true,
    lastSeenAt: observedAt,
    ticket: `ticket-${runtimeId}`,
    metadata: JSON.stringify({ assistantDevice: {
      deviceId: assistantId,
      displayName: assistantId,
      platform: "desktop",
      arch: "unknown",
      hostname: "test",
      trust: "paired",
      lastSeenAt: observedAt,
      capabilities: [],
    } }),
  };
}

describe("Agent Screen protected peer stream", () => {
  it("publishes a route revision when OpenRTC replaces a public connection", async () => {
    const plane = createAssistantBrowserOpenRtcControlPlane({
      apiKey: "pk_test_assistant",
      principalId: "same-account",
      auth: { getAssertion: async () => "test-assertion" },
      runtime: "native",
      displayName: "Test",
      deviceId: "mobile",
    }) as any;
    plane.roster.set("runtime-desktop", runtimeDevice("runtime-desktop", "desktop"));
    plane.client = { resolveStreamPeer: vi.fn().mockResolvedValue({ deviceId: "runtime-desktop" }) };
    const revisions: number[] = [];
    plane.onSnapshot((snapshot: { applicationRouteRevision?: number }) => {
      revisions.push(snapshot.applicationRouteRevision ?? 0);
    });
    const connection = { peerId: "peer-desktop" };
    plane.screenConnections.set(connection.peerId, connection);
    plane.resolvePublicConnection(connection);

    await vi.waitFor(() => expect(revisions.at(-1)).toBe(1));
    expect(plane.getSnapshot().applicationRouteRevision).toBe(1);
  });

  it("requires a routable device and a public capability connection for native commands", async () => {
    const plane = createAssistantBrowserOpenRtcControlPlane({
      apiKey: "pk_test_assistant",
      principalId: "same-account",
      auth: { getAssertion: async () => "test-assertion" },
      runtime: "native",
      displayName: "Test",
      deviceId: "mobile",
    }) as any;
    const status = (settledReady: boolean) => ({ ...runtimeDevice("runtime-desktop", "desktop"),
      presenceStatus: "online", connectionStatus: "connected", settledReady });
    plane.nativeConversationChannel = {};
    plane.client = {};
    vi.useFakeTimers();
    try {
      const unavailable = async () => {
        const result = expect(plane.nativePeerIdForAssistantDevice("desktop")).rejects.toThrow("no public connection");
        await vi.advanceTimersByTimeAsync(30_000);
        await result;
      };
      await expect(plane.nativePeerIdForAssistantDevice("desktop")).rejects.toThrow("No OpenRTC route");
      plane.roster.set("runtime-desktop", status(true));
      await unavailable();

      plane.screenConnections.set("peer-desktop", { peerId: "peer-desktop" });
      plane.publicConnectionRuntimeDeviceIds.set("peer-desktop", "runtime-desktop");
      await expect(plane.nativePeerIdForAssistantDevice("desktop")).resolves.toBe("peer-desktop");

      plane.roster.set("runtime-desktop", status(false));
      await unavailable();
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends captures through the protected screen channel for the resolved device", async () => {
    const plane = createAssistantBrowserOpenRtcControlPlane({
      apiKey: "pk_test_assistant", principalId: "same-account",
      auth: { getAssertion: async () => "test" }, runtime: "native",
      displayName: "Host", deviceId: "desktop",
    }) as any;
    plane.started = true;
    plane.client = {};
    plane.roster.set("runtime-mobile", runtimeDevice("runtime-mobile", "mobile"));
    plane.screenConnections.set("peer-mobile", { peerId: "peer-mobile" });
    plane.publicConnectionRuntimeDeviceIds.set("peer-mobile", "runtime-mobile");
    plane.agentScreenChannel = { sendFrame: vi.fn().mockResolvedValue(undefined) };
    await plane.sendAgentScreenFrame("mobile", frame);
    expect(plane.agentScreenChannel.sendFrame).toHaveBeenCalledExactlyOnceWith("peer-mobile", frame);
  });
});
