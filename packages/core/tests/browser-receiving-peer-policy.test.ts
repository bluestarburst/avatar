// Deterministic SDK spies only: no native build, authentication, enrollment or transport contact.
import { afterEach, expect, it, vi } from "vitest";
const sdk = vi.hoisted(() => ({ create: vi.fn(), runtime: undefined as unknown }));
vi.mock("openrtc/native", () => ({ OpenRTC: sdk.create }));
vi.mock("openrtc-tauri/ipc", () => ({ createBridge: () => ({}) }));
vi.mock("openrtc/runtime", () => ({ runtimeFromCapability: () => sdk.runtime }));
import { createTransfer, transferFromRuntime } from "openrtc-file-transfer";
import { MESSAGE_SPEECH_CHANNEL_DESCRIPTOR, messageSpeechFile, messageSpeechMetadata, speechDigest } from "../src/conversation/messageSpeechTransfer.js";
import { speechWave } from "./fixtures/speech.js";
import { createAssistantBrowserOpenRtcControlPlane, type BrowserOpenRtcControlPlaneConfig } from "../src/browser.js";

function runtimeDevice(runtimeId: string, assistantId: string) {
  const observedAt = new Date().toISOString();
  return { deviceId: runtimeId, deviceName: assistantId, online: true, lastSeenAt: observedAt, ticket: `fixture-${runtimeId}`,
    metadata: JSON.stringify({ assistantDevice: { deviceId: assistantId, displayName: assistantId, platform: "desktop", arch: "unknown",
      hostname: "fixture", trust: "paired", lastSeenAt: observedAt, capabilities: [] } }) };
}
async function fixture(config: Partial<BrowserOpenRtcControlPlaneConfig> = {}, approvedRosterId = "qa-sender", transferRuntime: Record<string, unknown> = {}) {
  vi.stubGlobal("window", config.runtime === "browser" ? {} : { __TAURI_INTERNALS__: {} });
  const connect = vi.fn(async () => undefined);
  const send = vi.fn(async () => undefined);
  const peersWait = vi.fn();
  const callbacks = new Map<string, (event: { peerId: string; message: unknown }) => void>();
  let onConnection: ((connection: { peerId: string; onClose(callback: () => void): void }) => void) | undefined;
  const mesh: { emit?: (status: import("openrtc").MeshStatus) => void } = {};
  const reconnect = vi.fn(async () => undefined);
  const handle = { channels: transferRuntime.channels, connect, close: vi.fn(async () => undefined), reconnect,
    watchMesh: vi.fn((callback: (status: import("openrtc").MeshStatus) => void) => { mesh.emit = callback; callback({ state: "connecting" }); return () => { mesh.emit = undefined; }; }),
    onConnection: vi.fn(callback => { onConnection = callback; return () => undefined; }),
    channel: vi.fn(name => ({ sendTo: send, onMessage: (callback: (event: { peerId: string; message: unknown }) => void) => { callbacks.set(name, callback); return () => callbacks.delete(name); } })) };
  const start = vi.fn(async (_options: Parameters<import("openrtc").Client["devices"]["start"]>[0]) => handle);
  const root = { channels: { register: vi.fn() }, devices: { start, localId: async () => "sdk-receiver" }, close: vi.fn(async () => undefined) };
  sdk.runtime = { devices: { watchWithStatus: vi.fn(callback => {
    callback([runtimeDevice("runtime-approved", approvedRosterId), runtimeDevice("runtime-other", "non-qa")]); return () => undefined;
  }) }, resolveStreamPeer: vi.fn(async (peerId: string) => ({ deviceId: peerId.startsWith("peer-approved") ? "runtime-approved" : "runtime-other" })),
    peers: { waitConnected: peersWait }, ...transferRuntime };
  sdk.create.mockResolvedValue(root);
  const onConversationMessage = vi.fn(); const onHarnessMessage = vi.fn(); const onAgentScreenFrame = vi.fn(); const onTrace = vi.fn();
  const plane = createAssistantBrowserOpenRtcControlPlane({ apiKey: "pk_fixture", principalId: "fixture-user", auth: { getAssertion: async () => "never-requested" },
    deviceId: "receiver", displayName: "Receiver", runtime: "native", clientFactory: async () => root as any, onConversationMessage, onHarnessMessage, onAgentScreenFrame, onTrace, ...config });
  await plane.start();
  const openConnection = (peerId: string) => onConnection!({ peerId, onClose: () => undefined });
  return { plane, start, connect, send, peersWait, callbacks, openConnection, onConversationMessage, onHarnessMessage, onAgentScreenFrame, onTrace, mesh, reconnect };
}
afterEach(() => { vi.unstubAllGlobals(); sdk.create.mockReset(); });

it("uses standard eight-peer online startup and no explicit extra connect", async () => {
  const f = await fixture();
  expect(f.start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ autoConnect: "online", maxPeers: 8 }));
  expect(f.start.mock.calls[0]?.[0]).not.toHaveProperty("autoConnectExcludedDeviceIds");
  expect(f.connect).not.toHaveBeenCalled(); await f.plane.stop();
});

it("shows OpenRTC's mesh state and failures, and re-arms only through reconnect()", async () => {
  const f = await fixture();
  const failure = { stage: "connect" as const, httpStatus: 429, code: "app-rate-limited", retryable: true, terminal: true, attempt: 6, maxAttempts: 6, avenue: { kind: "user" as const, id: "u" } };
  sdk.create.mock.lastCall![0].onCoordinationFailure(failure);
  expect(f.onTrace).toHaveBeenCalledWith(expect.objectContaining({ kind: "coordination-failure",
    coordinationFailure: { stage: "connect", httpStatus: 429, code: "app-rate-limited", retryable: true, terminal: true, attempt: 6, maxAttempts: 6 } }));
  f.mesh.emit!({ state: "parked", failure });
  expect(f.plane.getSnapshot().meshStatus).toEqual({ state: "parked", failure });
  await expect(f.plane.reconnect()).resolves.toBe(true);
  expect(f.reconnect).toHaveBeenCalledOnce();
  expect(f.start).toHaveBeenCalledOnce();
  await f.plane.stop();
  expect(f.plane.getSnapshot().meshStatus).toBeUndefined();
  await expect(f.plane.reconnect()).resolves.toBe(false);
});

it("publishes the SDK installation ID on a fresh device and keeps it across avenue restarts", async () => {
  const { plane, start } = await fixture({ deviceId: "", deviceRole: "client" });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    expect(plane.getSnapshot().localDevice.deviceId).toBe("sdk-receiver");
    const metadata = JSON.parse(start.mock.lastCall![0]!.profile!.metadata!);
    expect(metadata).toMatchObject({ role: "client", assistantDevice: { deviceId: "sdk-receiver" } });
    expect(metadata).not.toHaveProperty("deviceId");
    await plane.stop();
    if (attempt === 0) await plane.start();
  }
});

it("keeps a pinned SDK peer when another roster device claims the same legacy product ID", async () => {
  const f = await fixture({
    approvedConversationPeerDeviceId: "qa-sender",
    approvedOpenRtcPeerDeviceId: "runtime-other",
  }, "qa-sender", {
    devices: { watchWithStatus: (callback: (records: ReturnType<typeof runtimeDevice>[]) => void) => {
      callback([runtimeDevice("runtime-approved", "qa-sender"), runtimeDevice("runtime-other", "qa-sender")]);
      return () => undefined;
    } },
  });
  await f.plane.connectConversationDevice("qa-sender");
  expect(f.connect).toHaveBeenCalledExactlyOnceWith("runtime-other");
  const message = { type: "device_enrollment_result", payload: {
    senderDeviceId: "qa-sender", targetDeviceId: "receiver", result: { payload: "fixture", signature: "fixture" },
  } };
  const receive = f.callbacks.get("assistant_conversation")!;
  receive({ peerId: "peer-approved", message });
  receive({ peerId: "peer-other", message });
  await vi.waitFor(() => expect(f.onTrace).toHaveBeenCalledWith(expect.objectContaining({
    kind: "conversation-handler-rejected", peerDeviceId: "peer-approved",
  })));
  expect(f.onConversationMessage).toHaveBeenCalledExactlyOnceWith(message, "runtime-other");
  await f.plane.stop();
});

it("starts a receiver with no automatic dialing and connects one exact mapped Assistant peer", async () => {
  const excluded = ["excluded-durable-sdk-device"];
  const f = await fixture({ deviceStartupPolicy: { autoConnect: "none", maxPeers: 1, autoConnectExcludedDeviceIds: excluded }, approvedConversationPeerDeviceId: "qa-sender" });
  expect(f.start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ autoConnect: "none", maxPeers: 1, autoConnectExcludedDeviceIds: excluded }));
  expect(f.start.mock.calls[0]?.[0].autoConnectExcludedDeviceIds).not.toBe(excluded);
  expect(f.connect).not.toHaveBeenCalled();
  await f.plane.connectConversationDevice("qa-sender");
  expect(f.connect).toHaveBeenCalledExactlyOnceWith("runtime-approved");
  expect(f.peersWait).not.toHaveBeenCalled();
  await expect(f.plane.connectConversationDevice("non-qa")).rejects.toThrow("approved device binding");
  await expect(f.plane.connectConversationDevice("runtime-approved")).rejects.toThrow("approved device binding");
  expect(f.connect).toHaveBeenCalledTimes(1);
  // Same-account discovery remains visible in the existing SDK roster.
  expect((f.plane as any).roster.has("runtime-other")).toBe(true);
  await f.plane.stop();
});

it("denies nonapproved application sends before any SDK wait or dispatch", async () => {
  const f = await fixture({ approvedConversationPeerDeviceId: "qa-sender", deviceStartupPolicy: { autoConnect: "none", maxPeers: 1 } });
  const addressing = { senderDeviceId: "receiver", targetDeviceId: "non-qa" };
  await expect(f.plane.sendConversationDeviceEnrollmentRequest(addressing as any)).rejects.toThrow("approved device binding");
  await expect(f.plane.sendConversationDeviceEnrollmentResult(addressing as any)).rejects.toThrow("approved device binding");
  await expect(f.plane.sendConversationWorkspaceEnvelope(addressing as any)).rejects.toThrow("approved device binding");
  await expect(f.plane.sendHarnessMessage(addressing as any)).rejects.toThrow("approved device binding");
  await expect(f.plane.sendAgentScreenFrame("non-qa", {} as any)).rejects.toThrow("approved device binding");
  await expect(f.plane.sendToolResultImage("non-qa", {} as any, "", new AbortController().signal)).rejects.toThrow("approved device binding");
  await expect(f.plane.waitForConversationTarget("non-qa")).rejects.toThrow("approved device binding");
  expect(f.connect).not.toHaveBeenCalled(); expect(f.peersWait).not.toHaveBeenCalled(); expect(f.send).not.toHaveBeenCalled();
  expect(f.onConversationMessage).not.toHaveBeenCalled(); expect(f.onHarnessMessage).not.toHaveBeenCalled();
  await f.plane.stop();
});

it.each(["native", "browser"] as const)("rejects nonapproved %s conversation, harness and screen input before application delivery", async (runtime) => {
  const f = await fixture({ runtime, approvedConversationPeerDeviceId: "qa-sender" });
  // Incoming SDK contact is permitted; only the application boundary is fenced.
  for (const name of ["assistant_conversation", "assistant_harness", "assistant_screen"]) f.callbacks.get(name)!({ peerId: "peer-other", message: { arbitrary: "not dispatched or decoded" } });
  await vi.waitFor(() => expect(f.onTrace.mock.calls.filter(([event]) => ["conversation-handler-rejected", "harness-handler-rejected", "agent-screen-frame-rejected"].includes(event.kind))).toHaveLength(3));
  expect(f.onConversationMessage).not.toHaveBeenCalled(); expect(f.onHarnessMessage).not.toHaveBeenCalled(); expect(f.onAgentScreenFrame).not.toHaveBeenCalled();
  expect(f.send).not.toHaveBeenCalled(); expect(f.connect).not.toHaveBeenCalled();
  const message = { type: "device_enrollment_request", payload: { senderDeviceId: "qa-sender", targetDeviceId: "receiver", request: { payload: "static-fixture-no-key", signature: "static-fixture-no-signing" } } };
  f.callbacks.get("assistant_conversation")!({ peerId: "peer-approved", message });
  await vi.waitFor(() => expect(f.onConversationMessage).toHaveBeenCalledExactlyOnceWith(message));
  // An admitted approved transport cannot claim a different application sender.
  f.callbacks.get("assistant_conversation")!({ peerId: "peer-approved", message: { ...message, payload: { ...message.payload, senderDeviceId: "non-qa" } } });
  await vi.waitFor(() => expect(f.onTrace.mock.calls.filter(([event]) => event.kind === "conversation-handler-rejected")).toHaveLength(2));
  expect(f.onConversationMessage).toHaveBeenCalledTimes(1);
  await f.plane.stop();
});

it("rejects absent approved roster targets without invoking SDK connect", async () => {
  const f = await fixture({ approvedConversationPeerDeviceId: "missing" });
  await expect(f.plane.connectConversationDevice("missing")).rejects.toThrow("absent from the current device roster");
  expect(f.connect).not.toHaveBeenCalled(); await f.plane.stop();
});

it("closes nonapproved admitted browser streams before reading or installing an application link", async () => {
  const f = await fixture({ approvedConversationPeerDeviceId: "qa-sender" });
  for (const method of ["acceptIncomingConversationLink", "acceptIncomingHarnessLink"]) {
    const cancel = vi.fn(); const abort = vi.fn();
    const incoming = { remoteNodeId: "peer-other", type: "bi", stream: {
      recv: new ReadableStream({ cancel }), send: new WritableStream({ abort }),
    } };
    await (f.plane as any)[method](incoming, sdk.runtime);
    expect(cancel).toHaveBeenCalledOnce(); expect(abort).toHaveBeenCalledOnce();
    expect(incoming.stream.recv.locked).toBe(false); expect(incoming.stream.send.locked).toBe(false);
  }
  expect((f.plane as any).conversationLinks.size).toBe(0); expect((f.plane as any).harnessLinks.size).toBe(0);
  expect(f.onConversationMessage).not.toHaveBeenCalled(); expect(f.onHarnessMessage).not.toHaveBeenCalled(); expect(f.send).not.toHaveBeenCalled();
  await f.plane.stop();
});

it("fences application enrollment, workspace and harness objects even after a stream has resolved", async () => {
  const f = await fixture({ approvedConversationPeerDeviceId: "qa-sender" });
  for (const type of ["device_enrollment_request", "device_enrollment_result", "workspace"]) {
    await expect((f.plane as any).deliverConversationMessage({ type, payload: { senderDeviceId: "non-qa", targetDeviceId: "receiver" } }, null))
      .rejects.toThrow("approved device binding");
  }
  await expect((f.plane as any).deliverHarnessMessage({ senderDeviceId: "non-qa", targetDeviceId: "receiver" }, null))
    .rejects.toThrow("approved device binding");
  expect(f.onConversationMessage).not.toHaveBeenCalled(); expect(f.onHarnessMessage).not.toHaveBeenCalled();
  await f.plane.stop();
});

it("retains the reviewed startup policy after caller-owned settings are mutated", async () => {
  const policy = { autoConnect: "none" as "none" | "online", maxPeers: 1, autoConnectExcludedDeviceIds: ["excluded"] };
  const f = await fixture({ deviceStartupPolicy: policy, approvedConversationPeerDeviceId: "qa-sender" });
  policy.autoConnect = "online"; policy.maxPeers = 16; policy.autoConnectExcludedDeviceIds.length = 0;
  await f.plane.stop();
  await f.plane.start();
  expect(f.start).toHaveBeenLastCalledWith(expect.objectContaining({ autoConnect: "none", maxPeers: 1,
    autoConnectExcludedDeviceIds: ["excluded"] }));
  await expect(f.plane.connectConversationDevice("non-qa")).rejects.toThrow("approved device binding");
  await f.plane.stop();
});


it("keeps both QA ends on none/one startup and allows only the receiver to dial its pinned sender", async () => {
  const sender = await fixture({ deviceId: "qa-sender", approvedConversationPeerDeviceId: "qa-receiver",
    deviceStartupPolicy: { autoConnect: "none", maxPeers: 1 }, enableToolResultImages: false }, "qa-receiver");
  const receiver = await fixture({ deviceId: "qa-receiver", approvedConversationPeerDeviceId: "qa-sender",
    deviceStartupPolicy: { autoConnect: "none", maxPeers: 1 } });
  for (const end of [sender, receiver]) {
    expect(end.start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ autoConnect: "none", maxPeers: 1 }));
    expect(end.connect).not.toHaveBeenCalled();
    await expect(end.plane.connectConversationDevice("non-qa")).rejects.toThrow("approved device binding");
    await expect(end.plane.sendConversationWorkspaceEnvelope({ senderDeviceId: "fixture", targetDeviceId: "non-qa" } as any))
      .rejects.toThrow("approved device binding");
    expect(end.connect).not.toHaveBeenCalled(); expect(end.send).not.toHaveBeenCalled();
  }
  await receiver.plane.connectConversationDevice("qa-sender");
  expect(receiver.connect).toHaveBeenCalledExactlyOnceWith("runtime-approved");
  expect(sender.connect).not.toHaveBeenCalled();
  await receiver.plane.stop(); await sender.plane.stop();
});


it("maps native recv/send streams for verified host speech delivery and acknowledgement", async () => {
  let incoming: ((stream: any) => unknown) | undefined;
  const receiverRuntime = { registerChannel: () => undefined, unregisterChannel: () => undefined,
    onChannelStream: (channelId: string, callback: (stream: any) => unknown) => {
      if (channelId === MESSAGE_SPEECH_CHANNEL_DESCRIPTOR.id) incoming = callback;
      return () => { if (incoming === callback) incoming = undefined; };
    } };
  const senderRuntime = { registerChannel: () => undefined, unregisterChannel: () => undefined,
    onChannelStream: () => () => undefined,
    openPeerBi: async () => {
      const outbound = new TransformStream<Uint8Array>();
      const reply = new TransformStream<Uint8Array>();
      queueMicrotask(() => incoming?.({ remoteNodeId: "peer-approved", type: "bi",
        channel: { channelId: MESSAGE_SPEECH_CHANNEL_DESCRIPTOR.id },
        stream: { recv: outbound.readable, send: reply.writable } }));
      return { readable: reply.readable, writable: outbound.writable };
    } };
  const bytes = speechWave(), received: Uint8Array[] = [];
  const binding = { requestId: "speech-runtime-test", conversationId: "chat", messageId: "reply", 
    textDigest: "a".repeat(64), model: "pocket", speed: 1, hostEpoch: "epoch",
    audio: { assetId: await speechDigest(bytes), byteLength: bytes.length, mimeType: "audio/wav" as const } };
  const sink = vi.fn(async (incoming: typeof binding, peer: string) => {
    expect(incoming).toEqual(binding); expect(peer).toBe("qa-sender");
    return { write: async (chunk: Uint8Array) => { received.push(chunk); }, close: async () => undefined,
      abort: async () => undefined, verifySha256: async (hash: string) => hash === await speechDigest(Buffer.concat(received)) };
  });
  const f = await fixture({ enableMessageSpeech: true, createMessageSpeechSink: sink }, "qa-sender", receiverRuntime);
  const sender = createTransfer(transferFromRuntime(senderRuntime as any), {
    channel: MESSAGE_SPEECH_CHANNEL_DESCRIPTOR, routing: "stream", chunkBytes: 32 * 1024,
    ackTimeoutMs: 250, maxRecoveryAttempts: 0 });
  sender.onIncoming({ onFile: () => undefined });
  try {
    await sender.send("receiver", await messageSpeechFile(binding, bytes), {
      transferId: binding.requestId, metadata: messageSpeechMetadata(binding), integrity: "sha256" });
    expect(Buffer.concat(received)).toEqual(Buffer.from(bytes));
    expect(sink).toHaveBeenCalledOnce();
    expect(f.onTrace).toHaveBeenCalledWith(expect.objectContaining({ kind: "message-speech-transfer-received", peerDeviceId: "peer-approved" }));
  } finally { sender.dispose(); await f.plane.stop(); }
});

it("replies on a device's newest connection when an older one was never closed", async () => {
  const f = await fixture({ approvedConversationPeerDeviceId: "qa-sender" });
  // A reloaded browser tab leaves its old connection open beside the new one.
  f.openConnection("peer-approved-old");
  f.openConnection("peer-approved-new");
  await vi.waitFor(() => expect(f.onTrace.mock.calls.filter(([event]) => event.kind === "native-public-connection-resolved")).toHaveLength(2));
  const issuedAt = new Date().toISOString();
  await f.plane.sendHarnessMessage({ protocolVersion: 1, type: "ack", messageId: "ack-1", senderDeviceId: "receiver",
    targetDeviceId: "qa-sender", harnessId: "harness-qa-sender-default", authorityEpoch: "authority-1", issuedAt,
    expiresAt: new Date(Date.now() + 60_000).toISOString(), ackedMessageId: "message-1", commandId: "command-1",
    action: "model.status", outcome: "accepted" });
  expect(f.send).toHaveBeenCalledExactlyOnceWith("peer-approved-new", expect.anything());
  await f.plane.stop();
});

it("matches inference replies to the addressed enrolled device and request", async () => {
  const f = await fixture();
  f.openConnection("peer-approved");
  await vi.waitFor(() => expect(f.onTrace).toHaveBeenCalledWith(expect.objectContaining({ kind: "native-public-connection-resolved" })));
  const request = { version: 1, type: "inference.request", requestId: "call", method: "GET", path: "/inference/v1/models" } as const;
  const pending = f.plane.requestInference("qa-sender", request);
  await vi.waitFor(() => expect(f.send).toHaveBeenCalledWith("peer-approved", request));
  const receive = f.callbacks.get("assistant_inference")!;
  const message = { version: 1, type: "inference.response", requestId: "call", body: "wrong", status: 200 };
  receive({ peerId: "peer-other", message });
  receive({ peerId: "peer-approved", message: { ...message, requestId: "other" } });
  receive({ peerId: "peer-approved", message: { ...message, body: "right" } });
  await expect(pending).resolves.toMatchObject({ body: "right" });
  const stopped = expect(f.plane.requestInference("qa-sender", request)).rejects.toThrow("stopped");
  await vi.waitFor(() => expect(f.send).toHaveBeenCalledTimes(2));
  await f.plane.stop();
  await stopped;
});

it("sends the first messages on a new route without waiting for OpenRTC's quiet window", async () => {
  const f = await fixture();
  // OpenRTC answers this only three seconds after the route last changed.
  f.peersWait.mockReturnValue(new Promise(() => undefined));
  f.openConnection("peer-approved");
  await vi.waitFor(() => expect(f.onTrace).toHaveBeenCalledWith(expect.objectContaining({ kind: "native-public-connection-resolved" })));
  const request = { senderDeviceId: "receiver", targetDeviceId: "qa-sender", request: { payload: "fixture", signature: "fixture" } };
  void f.plane.sendConversationDeviceEnrollmentRequest(request).catch(() => undefined);
  await vi.waitFor(() => expect(f.send).toHaveBeenCalledExactlyOnceWith("peer-approved",
    { type: "device_enrollment_request", payload: request }));
  await f.plane.stop();
});

it("expires discovery during peer resolution without sending a late request", async () => {
  const f = await fixture();
  vi.useFakeTimers();
  try {
    const result = expect(f.plane.requestInference("qa-sender", {
      version: 1, type: "inference.request", requestId: "late", method: "GET", path: "/inference/v1/models",
    })).rejects.toThrow("waiting for the enrolled device");
    await vi.advanceTimersByTimeAsync(15_000);
    await result;
    f.openConnection("peer-approved");
    await vi.advanceTimersByTimeAsync(1);
    expect(f.onTrace).toHaveBeenCalledWith(expect.objectContaining({ kind: "native-public-connection-resolved" }));
    expect(f.send).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
    await f.plane.stop();
  }
});

it("distinguishes an unanswered catalog request from an unavailable peer", async () => {
  const f = await fixture();
  f.openConnection("peer-approved");
  await vi.waitFor(() => expect(f.onTrace).toHaveBeenCalledWith(expect.objectContaining({ kind: "native-public-connection-resolved" })));
  vi.useFakeTimers();
  try {
    const result = expect(f.plane.requestInference("qa-sender", {
      version: 1, type: "inference.request", requestId: "lost", method: "GET", path: "/inference/v1/models",
    })).rejects.toThrow("waiting for the enrolled host to reply");
    await vi.advanceTimersByTimeAsync(15_000);
    await result;
    expect(f.send).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
    await f.plane.stop();
  }
});

it("sends only a coalesced timestamp to connected peers and drops stale, misdirected or unauthorized input", async () => {
  const onRemoteActivity = vi.fn();
  const f = await fixture({ approvedConversationPeerDeviceId: "qa-sender", approvedOpenRtcPeerDeviceId: "runtime-approved", onRemoteActivity });
  f.plane.signalActivity("qa-sender");
  expect(f.send).not.toHaveBeenCalled();
  f.openConnection("peer-approved");
  await vi.waitFor(() => expect(f.onTrace).toHaveBeenCalledWith(expect.objectContaining({ kind: "native-public-connection-resolved" })));
  f.plane.signalActivity("qa-sender");
  f.plane.signalActivity("qa-sender");
  expect(f.send).toHaveBeenCalledExactlyOnceWith("peer-approved", { target: "qa-sender", at: expect.any(Number) });
  expect(f.peersWait).not.toHaveBeenCalled();
  const receive = f.callbacks.get("assistant_activity")!;
  const message = { target: "receiver", at: Date.now() };
  receive({ peerId: "peer-other", message });
  for (const invalid of [{ ...message, at: 0 }, { ...message, target: "other" }, { ...message, text: "draft" }]) {
    receive({ peerId: "peer-approved", message: invalid });
  }
  receive({ peerId: "peer-approved", message });
  await vi.waitFor(() => expect(onRemoteActivity).toHaveBeenCalledExactlyOnceWith("qa-sender"));
  await f.plane.stop();
  expect(f.callbacks.has("assistant_activity")).toBe(false);
});
