import { expect, it, vi } from "vitest";
import { createHermesVoiceProjection } from "../src/hermesVoiceProjection.js";
import { projectTaskVoiceStatus } from "@assistant/core/presentation";
import type { HermesFeatureStatus } from "@assistant/adapters";

const statuses: HermesFeatureStatus[] = [
  { feature: "voice_mode", supported: true, configured: true },
  { feature: "wake_word", supported: true, configured: true, running: true },
];

it("starts unknown and only projects explicit support and actual Gateway connectivity", () => {
  const feed = createHermesVoiceProjection();
  expect(feed.getSnapshot()).toEqual({});
  feed.applyFeatureStatuses(statuses);
  expect(feed.getSnapshot()).toEqual({ source: "hermes", supported: true });
  feed.applyGatewayEvent({ type: "gateway.connected" });
  expect(feed.getSnapshot()).toEqual({ source: "hermes", supported: true, gatewayConnected: true });
  feed.applyFeatureStatuses(statuses);
  expect(feed.getSnapshot().wakeState).toBe("listening");
  feed.applyFeatureStatuses([{ ...statuses[1]!, running: false }]);
  expect(feed.getSnapshot().wakeState).toBe("stopped");
});

it("requires the matching active capture session and maps transcribing to processing", () => {
  const feed = createHermesVoiceProjection();
  feed.applyGatewayEvent({ type: "gateway.connected" });
  feed.applyFeatureStatuses(statuses);
  for (const sessionId of [undefined, "stale"]) feed.applyGatewayEvent({ type: "voice.status", sessionId, payload: { state: "recording" } }, "capture");
  feed.applyGatewayEvent({ type: "voice.status", sessionId: "capture", payload: { state: "recording" } });
  expect(feed.getSnapshot().voiceState).toBeUndefined();
  feed.applyGatewayEvent({ type: "voice.status", sessionId: "capture", payload: { state: "transcribing" } }, "capture");
  expect(feed.getSnapshot().voiceState).toBe("processing");
  feed.applyGatewayEvent({ type: "voice.transcript", sessionId: "stale", payload: { text: "untrusted transcript" } }, "capture");
  expect(feed.getSnapshot().voiceState).toBe("processing");
  feed.applyGatewayEvent({ type: "voice.transcript", sessionId: "capture", payload: { text: "Transcript is not retained" } }, "capture");
  expect(feed.getSnapshot().voiceState).toBe("idle");
  expect(JSON.stringify(feed.getSnapshot())).not.toContain("Transcript");
  feed.applyGatewayEvent({ type: "voice.status", sessionId: "capture", payload: { state: "fabricated" } }, "capture");
  expect(feed.getSnapshot().voiceState).toBeUndefined();
});

it("disconnect clears active evidence and wake detection never invents recording", () => {
  const feed = createHermesVoiceProjection();
  feed.applyGatewayEvent({ type: "gateway.connected" }); feed.applyFeatureStatuses(statuses);
  feed.applyGatewayEvent({ type: "wake.detected", payload: { arbitrary: "payload" } });
  expect(feed.getSnapshot().voiceState).toBeUndefined();
  feed.applyGatewayEvent({ type: "voice.status", sessionId: "capture", payload: { state: "recording" } }, "capture");
  feed.applyGatewayEvent({ type: "gateway.disconnected" });
  expect(feed.getSnapshot()).toEqual({ source: "hermes", supported: true, gatewayConnected: false });
  feed.applyGatewayEvent({ type: "voice.status", sessionId: "capture", payload: { state: "recording" } }, "capture");
  expect(feed.getSnapshot().voiceState).toBeUndefined();
  feed.applyGatewayEvent({ type: "gateway.connected" });
  expect(feed.getSnapshot().wakeState).toBeUndefined();
});

it("keeps unsupported and missing evidence explicit and excludes unrelated features", () => {
  const feed = createHermesVoiceProjection();
  feed.applyFeatureStatuses([{ feature: "computer_use", supported: true, configured: true }]);
  expect(feed.getSnapshot()).toEqual({ source: "hermes" });
  feed.applyFeatureStatuses(statuses.map(status => ({ ...status, supported: false })));
  const project = () => projectTaskVoiceStatus({ conversationId: "chat", runs: [], completionMessages: [], voice: feed.getSnapshot() }).voice;
  expect(project()).toMatchObject({ support: "unsupported", state: "unsupported", wake: "unsupported" });
  feed.applyFeatureStatuses([]);
  expect(project()).toMatchObject({ support: "unknown", state: "unknown", wake: "unknown" });
});

it("notifies subscribers on evidence changes and stops after unsubscribe without owning runtime state", () => {
  const feed = createHermesVoiceProjection(); const listener = vi.fn(); const stop = feed.subscribe(listener);
  feed.applyGatewayEvent({ type: "gateway.connected" }); expect(listener).toHaveBeenCalledTimes(1);
  feed.applyGatewayEvent({ type: "gateway.connected" }); expect(listener).toHaveBeenCalledTimes(1);
  const exposed = feed.getSnapshot(); exposed.gatewayConnected = false;
  expect(feed.getSnapshot().gatewayConnected).toBe(true);
  stop(); stop(); feed.applyGatewayEvent({ type: "gateway.disconnected" }); expect(listener).toHaveBeenCalledTimes(1);
});

it("updates the actual desktop facade from the existing voice feed and unsubscribes both sources", async () => {
  const { createDesktopAssistantPresentation } = await import("../src/assistantPresentation.js");
  const { logConversation } = await import("@assistant/core/conversation");
  const { conversation } = logConversation("chat", null, { hostDeviceId: "host", hostEpoch: "epoch" });
  const workspace = { activeConversationId: "chat", conversations: [conversation],
    projections: { chat: { conversation, members: [], messages: [], runs: [], approvals: [], streaming: [], historyHasMore: false, historyHighWaterCursor: "1" } },
    drafts: {}, outbox: [], appliedCursor: "1", hintedCursor: "1", errors: [] };
  const workspaceStop = vi.fn(); const workspaceSubscribe = vi.fn(() => workspaceStop);
  const sendPrompt = vi.fn(async () => undefined);
  // Controller calls are stubbed; the desktop facade and projection feed are the production implementations.
  const controller = { getSnapshot: () => workspace, subscribe: workspaceSubscribe, sendPrompt,
    selectConversation: vi.fn(async () => undefined), decideApproval: vi.fn(async () => undefined), cancelRun: vi.fn(async () => undefined) };
  const feed = createHermesVoiceProjection();
  const facade = createDesktopAssistantPresentation(controller as unknown as import("../src/desktopConversationWorkspaceController.js").DesktopConversationWorkspaceController, feed);
  const listener = vi.fn(); const stop = facade.subscribe(listener);
  expect(facade.getSnapshot().taskVoice?.voice.support).toBe("unknown");
  feed.applyGatewayEvent({ type: "gateway.connected" }); feed.applyFeatureStatuses(statuses);
  feed.applyGatewayEvent({ type: "voice.status", sessionId: "capture", payload: { state: "transcribing" } }, "capture");
  expect(listener).toHaveBeenCalledTimes(3);
  expect(facade.getSnapshot().taskVoice?.voice).toMatchObject({ source: "hermes", evidence: "caller_supplied", support: "supported", state: "processing", wake: "listening" });
  expect(facade.getSnapshot().workspace).toBe(workspace);
  await facade.dispatch({ kind: "submit_prompt", text: "existing command", conversationId: "chat" });
  expect(sendPrompt).toHaveBeenCalledExactlyOnceWith("existing command", "chat");
  stop(); expect(workspaceStop).toHaveBeenCalledTimes(1);
  feed.applyGatewayEvent({ type: "gateway.disconnected" }); expect(listener).toHaveBeenCalledTimes(3);
});


it("clears failed capture evidence only for its owner and isolates observer errors", () => {
  const feed = createHermesVoiceProjection();
  feed.subscribe(() => { throw new Error("observer failure"); });
  const observed = vi.fn(); feed.subscribe(observed);
  expect(() => feed.applyGatewayEvent({ type: "gateway.connected" })).not.toThrow();
  feed.applyGatewayEvent({ type: "voice.status", sessionId: "capture", payload: { state: "recording" } }, "capture");
  feed.clearCaptureEvidence("old-capture");
  expect(feed.getSnapshot().voiceState).toBe("recording");
  feed.clearCaptureEvidence("capture");
  expect(feed.getSnapshot().voiceState).toBeUndefined();
  expect(observed).toHaveBeenCalledTimes(3);
});
