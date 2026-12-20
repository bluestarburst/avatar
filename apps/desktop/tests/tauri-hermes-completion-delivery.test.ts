// @vitest-environment happy-dom
// Mock qualification: real adapter, host, signed protocol and controllers; no live Hermes process.
import { afterEach, expect, it, vi } from "vitest";
import { ConversationWorkspaceController, createPairingIdentity, InMemoryExecutorStore,
  type ConversationWorkspaceEnvelope, type PairedDeviceRecord } from "@assistant/core/conversation";
import { ConversationHostService } from "../src/conversationHostService.js";
import { ConversationWorkspaceHostProtocol } from "../src/conversationWorkspaceHostProtocol.js";
const native = vi.hoisted(() => ({ invoke: vi.fn(), listen: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: native.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: native.listen }));
import { TauriHermesHarnessAdapter, type NativeHarnessEvent } from "../src/tauriBridge.js";

import { clientPrompt, hostService, hostThread, replicate, TurnLog, history as readThread } from "./support/turnLog.js";
afterEach(() => { vi.restoreAllMocks(); native.invoke.mockReset(); native.listen.mockReset(); Reflect.deleteProperty(window, "__TAURI_INTERNALS__"); });

it.each([false, true])("delivers a post-turn completion (scheduled=%s) to two signed clients while a second foreground turn owns the gate", async (scheduled) => {
  Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {}, configurable: true });
  const listeners = new Set<(event: { payload: NativeHarnessEvent }) => void>();
  native.listen.mockImplementation(async (_name, callback) => { listeners.add(callback); return () => listeners.delete(callback); });
  const emit = (event: NativeHarnessEvent) => { for (const listener of [...listeners]) listener({ payload: event }); };
  let release!: () => void;
  const foreground = new Promise<void>((resolve) => { release = resolve; });
  const prompts: Array<{ requestId: string; sessionId: string; input: string }> = [];
  native.invoke.mockImplementation(async (command, args) => {
    if (command === "assistant_desktop_harness_memory") return { status: { providerId: "fixture", displayName: "Fixture memory", version: "1", namespace: "assistant", health: "ready", capabilities: { search: true, inspect: true, correct: true, forget: true, pin: false, flush: true, export: false, restore: false }, lastSuccessfulSyncAt: null, message: null, updatedAt: "2026-10-03T12:00:00.000Z" }, records: [], artifactId: null };
    if (command === "assistant_desktop_hermes_management_request" && args.path.endsWith("acknowledge_chat_completion")) {
      const committed = readThread(service, args.body.conversationId);
      expect(committed.messages.some(message => message.text === "Slow child finished.")).toBe(true);
      return { status: "acknowledged" };
    }
    if (command === "assistant_desktop_harness_create_session") return args.sessionId ?? "native-session";
    if (command === "assistant_desktop_harness_prompt") {
      prompts.push(args);
      // Companion inputs carry host context; trigger the mock on the user's
      // actual turn instead of assuming the entire Hermes prompt is raw text.
      const userText = args.input.split("\n\nUser message:\n").at(-1);
      emit({ kind: "agent_message_chunk", requestId: args.requestId, sessionId: args.sessionId, text: userText === "second" ? "Foreground continues" : "First reply", payload: {} });
      if (userText === "second") {
        emit({ kind: "permission_request", requestId: args.requestId, sessionId: args.sessionId, payload: { id: 7,
          params: { sessionId: args.sessionId, toolCall: { toolCallId: "approval-tool", kind: "edit", title: "Approve edit" },
            options: [{ optionId: "deny_once", kind: "deny_once", name: "Deny" }] } } });
        await foreground;
      }
      return `reply:${args.input}`;
    }
  });
  const now = new Date("2026-10-03T12:00:00.000Z");
  const host = await createPairingIdentity("completion-host");
  const identities = await Promise.all([createPairingIdentity("completion-a"), createPairingIdentity("completion-b")]);
  const repository = new InMemoryExecutorStore();
  const errors = vi.fn();
  let protocol!: ConversationWorkspaceHostProtocol;
  const service = hostService({ repository, harness: new TauriHermesHarnessAdapter(() => "fixture-model"), hostDeviceId: host.deviceId,
    onCommitted: (conversationId, cursor) => protocol.publishCommitted(conversationId, cursor), onStream: event => protocol.publishStream(event), onError: errors });
  const metadata = await service.initialize();
  const pairings = new Map<string, PairedDeviceRecord>(identities.map(identity => [identity.deviceId, { deviceId: identity.deviceId,
    hostDeviceId: host.deviceId, pairingEpoch: "pairing-1", signingPublicKey: JSON.stringify(identity.publicKey), pairedAt: now.toISOString() }]));
  const clients = new Map<string, ConversationWorkspaceController>();
  let secondOnline = true;
  const intents: ConversationWorkspaceEnvelope[] = [];
  protocol = new ConversationWorkspaceHostProtocol({ hostIdentity: host, service,
    getPairedDevice: async id => pairings.get(id), listPairedDevices: async () => [...pairings.values()], now: () => now,
    send: async envelope => { if (envelope.targetDeviceId === identities[1]!.deviceId && !secondOnline) return; await clients.get(envelope.targetDeviceId)?.receive(envelope, host.deviceId); } });
  for (const identity of identities) clients.set(identity.deviceId, new ConversationWorkspaceController({ identity, hostDeviceId: host.deviceId,
    hostSigningPublicKey: host.publicKey, pairingEpoch: "pairing-1", hostEpoch: metadata.hostEpoch, now: () => now,
    transport: { send: async envelope => { intents.push(envelope); await protocol.handleEnvelope(envelope); } } }));
  const [a, b] = identities.map(identity => clients.get(identity.deviceId)!) as [ConversationWorkspaceController, ConversationWorkspaceController];
  const members = identities.map(identity => identity.deviceId);
  const chat = await hostThread(service, "Assistant", "assistant");
  const other = await hostThread(service, "Other");
  await replicate(a, service); await replicate(b, service); await a.selectConversation(chat.conversationId); await b.selectConversation(chat.conversationId);
  await clientPrompt(service, identities[0]!.deviceId, chat.conversationId, "first"); await service.waitForIdle(); await replicate(a, service); await replicate(b, service);
  expect(prompts).toHaveLength(1);
  const sessionId = prompts[0]!.sessionId;
  const completedRequest = prompts[0]!.requestId;
  expect(listeners.size).toBe(1); // The prompt listener is gone; host completion subscription remains.
  await clientPrompt(service, identities[0]!.deviceId, chat.conversationId, "second");
  await vi.waitFor(() => expect(prompts).toHaveLength(2));
  await vi.waitFor(async () => {
    a.store.setApprovals(await service.approvals());
    expect(a.getSnapshot().projections[chat.conversationId]?.approvals).toHaveLength(1);
  });
  const gate = await repository.listRecoverableRuns();
  expect(gate).toMatchObject([{ conversationId: chat.conversationId, state: "running" }]);
  const notice: NativeHarnessEvent = { kind: "background_completion", requestId: completedRequest, sessionId, payload: {
    version: 1, sessionId, targetSessionId: "acp-target", deliveryId: scheduled ? `hermes-chat:${"a".repeat(64)}` : "delegation:child:row:1", rowId: 1,
    noticeId: scheduled ? "bot_chat_result" : "child", text: "Slow child finished.",
    ...(scheduled ? { chatResult: { conversationId: chat.conversationId } } : {}) } };
  secondOnline = false;
  emit(notice);
  await vi.waitFor(async () => {
    await replicate(a, service);
    expect(a.getSnapshot().projections[chat.conversationId]?.messages.filter(m => m.text === "Slow child finished.")).toHaveLength(1);
  });
  emit(notice); // Stable row replay after callback retirement.
  await vi.waitFor(() => expect(a.getSnapshot().projections[chat.conversationId]?.streaming[0]?.text).toBe("Foreground continues"));
  expect(await repository.listRecoverableRuns()).toEqual(gate);
  expect(a.getSnapshot().projections[other.conversationId]?.messages).toEqual([]);
  if (scheduled) await vi.waitFor(() => expect(native.invoke.mock.calls.some(([command, args]) =>
    command === "assistant_desktop_hermes_management_request" && args.path.endsWith("acknowledge_chat_completion"))).toBe(true));
  expect(b.getSnapshot().projections[chat.conversationId]?.messages.some(m => m.text === "Slow child finished.")).toBe(false);
  secondOnline = true; await replicate(b, service); await b.selectConversation(chat.conversationId);
  const projected = b.getSnapshot().projections[chat.conversationId]!.messages.filter(m => m.text === "Slow child finished.");
  expect(projected).toHaveLength(1); expect(projected[0]).toMatchObject({ role: "assistant", runId: null, status: "final" });
  expect(a.getSnapshot().projections[chat.conversationId]!.messages).toEqual(b.getSnapshot().projections[chat.conversationId]!.messages);
  const logged = () => [chat, other].map(thread => readThread(service, thread.conversationId).messages);
  const before = logged();
  emit({ ...notice, sessionId: "foreign", payload: { ...(notice.payload as object), sessionId: "foreign", deliveryId: scheduled ? `hermes-chat:${"b".repeat(64)}` : "foreign" } });
  await vi.waitFor(() => expect(errors).toHaveBeenCalledTimes(1));
  expect(logged()).toEqual(before);
  if (scheduled) {
    emit({ ...notice, payload: { ...(notice.payload as object), deliveryId: `hermes-chat:${"c".repeat(64)}`,
      chatResult: { conversationId: other.conversationId } } });
    await vi.waitFor(() => expect(errors).toHaveBeenCalledTimes(2));
    expect(logged()).toEqual(before);
  }
  // Old request chunks on the same session stay outside the foreground stream.
  emit({ kind: "agent_message_chunk", sessionId, requestId: completedRequest, text: "old callback", payload: {} });
  expect(a.getSnapshot().projections[chat.conversationId]?.streaming[0]?.text).toBe("Foreground continues");
  b.store.setApprovals(await service.approvals());
  const approvalId = b.getSnapshot().projections[chat.conversationId]!.approvals[0]!.permissionRequestId;
  pairings.set(identities[1]!.deviceId, { ...pairings.get(identities[1]!.deviceId)!, revokedAt: now.toISOString() });
  await expect(b.renewActiveConversationSubscription()).rejects.toThrow("current pairing");
  await b.decideApproval(approvalId, "deny_once");
  const denied = intents.filter(envelope => envelope.senderDeviceId === identities[1]!.deviceId && envelope.payload.kind === "decide_approval").at(-1)!;
  await expect(protocol.handleEnvelope(denied)).rejects.toThrow();
  expect(native.invoke.mock.calls.filter(([command]) => command === "assistant_desktop_harness_respond_permission")).toHaveLength(0);
  release(); await service.waitForIdle();
  expect((readThread(service, chat.conversationId)).messages.filter(m => m.text === "Slow child finished.")).toHaveLength(1);
  await service.dispose();
});

it("reattaches an existing session after host restart and deduplicates a saved completion row", async () => {
  Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {}, configurable: true });
  const listeners = new Set<(event: { payload: NativeHarnessEvent }) => void>();
  native.listen.mockImplementation(async (_name, callback) => { listeners.add(callback); return () => listeners.delete(callback); });
  native.invoke.mockImplementation(async (command, args) => {
    if (command === "assistant_desktop_harness_create_session") { expect(listeners.size).toBe(1); return args.sessionId; }
  });
  const repository = new InMemoryExecutorStore();
  await repository.initialize("restart-host");
  await repository.saveHarnessSession({ conversationId: "saved-chat", adapterId: "hermes", harnessKind: "hermes", harnessSessionId: "saved-session",
    cwd: "/tmp/completion-fixture", state: "active", updatedAtMs: 1000 });
  const committed = vi.fn(), log = new TurnLog({}, "restart-host");
  const createHost = () => hostService({ log, repository, harness: new TauriHermesHarnessAdapter(() => "fixture-model"),
    hostDeviceId: "restart-host", onCommitted: committed });
  let service = createHost();
  await service.initialize();
  expect(native.invoke).toHaveBeenCalledWith("assistant_desktop_harness_create_session", { sessionId: "saved-session", cwd: "/tmp/completion-fixture" });
  const notice: NativeHarnessEvent = { kind: "background_completion", requestId: "retired-request", sessionId: "saved-session",
    payload: { version: 1, sessionId: "saved-session", targetSessionId: "target", rowId: 42, deliveryId: "delivery:42", text: "Restart result" } };
  for (const listener of listeners) listener({ payload: notice });
  await vi.waitFor(() => expect(committed).toHaveBeenCalledTimes(1));
  const saved = readThread(service, "saved-chat").messages;
  await service.dispose(); expect(listeners.size).toBe(0);
  service = createHost(); await service.initialize();
  for (const listener of listeners) listener({ payload: notice });
  await service.waitForIdle();
  expect(committed).toHaveBeenCalledTimes(1);
  expect(readThread(service, "saved-chat").messages).toEqual(saved);
  expect((readThread(service, "saved-chat")).messages).toEqual([
    expect.objectContaining({ role: "assistant", runId: null, text: "Restart result" }),
  ]);
  expect(native.invoke.mock.calls.filter(([command]) => command === "assistant_desktop_harness_prompt")).toHaveLength(0);
  await service.dispose();
});

it("continues attaching persisted sessions when an earlier session load fails", async () => {
  Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {}, configurable: true });
  native.listen.mockResolvedValue(() => undefined);
  const loaded: string[] = [];
  native.invoke.mockImplementation(async (command, args) => {
    if (command !== "assistant_desktop_harness_create_session") return;
    loaded.push(args.sessionId);
    if (loaded.length === 1) throw new Error("First session unavailable");
    return args.sessionId;
  });
  const repository = new InMemoryExecutorStore();
  await repository.initialize("multi-session-host");
  for (const [index, id] of ["first-chat", "later-chat"].entries()) {
    await repository.saveHarnessSession({ conversationId: id, adapterId: "hermes", harnessKind: "hermes", harnessSessionId: `session-${id}`,
      state: "active", updatedAtMs: 1000 });
  }
  const errors = vi.fn();
  const service = hostService({ repository, harness: new TauriHermesHarnessAdapter(() => "fixture-model"),
    hostDeviceId: "multi-session-host", onError: errors });
  await service.initialize();
  expect(loaded).toHaveLength(2);
  expect(new Set(loaded)).toEqual(new Set(["session-first-chat", "session-later-chat"]));
  expect(errors).toHaveBeenCalledTimes(1);
  expect(native.invoke.mock.calls.filter(([command]) => command === "assistant_desktop_harness_prompt")).toHaveLength(0);
  await service.dispose();
});
