// @vitest-environment happy-dom
// Real product repository + host + native adapter. RPC frames stand in for the
// process boundary; scripts/hermes-companion-e2e.py exercises installed Hermes.
import { afterEach, expect, it, vi } from "vitest";
import { ConversationWorkspaceController, conversationWorkspaceValueDigest, createPairingIdentity, InMemoryExecutorStore, DEFAULT_AGENT_ID, mainThreadId } from "@assistant/core/conversation";
import { ConversationHostService } from "../src/conversationHostService.js";
import { ConversationWorkspaceHostProtocol } from "../src/conversationWorkspaceHostProtocol.js";
const native = vi.hoisted(() => ({ invoke: vi.fn(), listen: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: native.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: native.listen }));
import { TauriHermesHarnessAdapter, type NativeHarnessEvent } from "../src/tauriBridge.js";


import { clientPrompt, hostService, loggedPrompt, TurnLog, replicate, turnLog, history as readThread } from "./support/turnLog.js";
const MAIN = mainThreadId(DEFAULT_AGENT_ID);
afterEach(() => { native.invoke.mockReset(); native.listen.mockReset(); Reflect.deleteProperty(window, "__TAURI_INTERNALS__"); });

/** The log records tasks as usual; the test also sees each event the host sent. */
function observedTasks(tasks: (event: unknown) => void): TurnLog {
  const log = new TurnLog({}, "companion-host");
  const record = log.execution.recordTask!;
  log.execution.recordTask = async event => { tasks(event); await record(event); };
  return log;
}

async function fixture(remoteProvider?: "ollama" | "cloudflare", resultState: "complete" | "interrupted" = "complete", tasks?: (event: unknown) => void) {
  Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {}, configurable: true });
  const listeners = new Set<(event: { payload: NativeHarnessEvent }) => void>();
  native.listen.mockImplementation(async (_name, callback) => { listeners.add(callback); return () => listeners.delete(callback); });
  const repository = new InMemoryExecutorStore();
  const errors = vi.fn();
  const profileActivity = vi.fn();
  const prompts: string[] = [];
  const admissions: Array<{ conversationId: string; runId: string }> = [];
  const results: Array<{ conversationId: string; runId: string }> = [];
  const harness = new TauriHermesHarnessAdapter(() => "qwen3.5:0.8b");
  let protocol: ConversationWorkspaceHostProtocol | undefined;
  const service = hostService({ repository, harness, hostDeviceId: "companion-host", onError: errors, onBackgroundProfile: profileActivity,
    ...(tasks ? { log: observedTasks(tasks) } : {}),
    onCommitted: async (id, cursor) => { await protocol?.publishCommitted(id, cursor); },
    onStream: async event => { await protocol?.publishStream(event); },
  });
  const models = remoteProvider ? {
    version: 2, feature: "hermes_bot_team_v1", enabled: false, goalMaxTurns: 20, fallbacks: {}, automaticRemoteFallback: false,
    assignments: Object.fromEntries(["conversation", "planning", "workers", "vision"].map(purpose => [purpose, {
      version: 1, provider: remoteProvider, connectionId: `host-${remoteProvider}`,
      model: remoteProvider === "ollama" ? purpose === "conversation" ? "qwen3.5:4b" : purpose === "planning" ? "qwen3.5:0.8b" : "qwen3.5:9b"
        : purpose === "conversation" || purpose === "planning" ? "@cf/google/gemma-4-26b-a4b-it" : "@cf/zai-org/glm-4.7-flash",
    }])),
  } : undefined;
  native.invoke.mockImplementation(async (command, args) => {
    if (command === "assistant_desktop_harness_create_session") return args.sessionId ?? "ordinary-session";
    if (command === "assistant_desktop_hermes_management_request") {
      if (args.path.endsWith("/status")) return { status: "ok", version: 1, enabled: true, companionModel: "qwen3.5:4b", workerModel: "qwen3.5:9b", capability: { version: 1, profileMessaging: true, isolatedModels: true, localWorkerOnly: true }, checkIns: { enabled: false }, ...(models ? { models } : {}) };
      if (args.path.endsWith("/session")) return { status: "ok", sessionId: "companion:companion-session" };
      if (args.path.endsWith("/admit")) {
        const run = (await repository.listRecoverableRuns()).find(run => run.runId === args.body.runId);
        expect(run).toMatchObject({ state: "running", conversationId: args.body.conversationId });
        admissions.push(args.body); return { status: "ok" };
      }
      if (args.path.endsWith("/result")) {
        expect((await repository.getRun(args.body.runId))?.state).toBe(resultState);
        const saved = (readThread(service, args.body.conversationId)).messages.at(-1);
        expect(saved?.status).toBe(resultState === "complete" ? "final" : "error");
        if (resultState === "complete") expect(saved?.text).toBeTruthy();
        results.push(args.body); return { status: "ok" };
      }
    }
    if (command === "assistant_desktop_harness_prompt") { prompts.push(args.sessionId); return "Hey, Morgan."; }
  });
  const metadata = await service.initialize();
  const clients: ConversationWorkspaceController[] = [];
  const identities = remoteProvider ? await Promise.all([
    createPairingIdentity("companion-client-a"), createPairingIdentity("companion-client-b"),
  ]) : [];
  if (remoteProvider) {
    const host = await createPairingIdentity("companion-host");
    const pairings = identities.map(identity => ({ deviceId: identity.deviceId, hostDeviceId: host.deviceId,
      pairingEpoch: "pairing-1", signingPublicKey: JSON.stringify(identity.publicKey), pairedAt: new Date().toISOString() }));
    protocol = new ConversationWorkspaceHostProtocol({ hostIdentity: host, service,
      getPairedDevice: async id => pairings.find(pair => pair.deviceId === id),
      listPairedDevices: async () => pairings,
      send: async envelope => { await clients[identities.findIndex(identity => identity.deviceId === envelope.targetDeviceId)]?.receive(envelope, host.deviceId); },
    });
    for (const identity of identities) clients.push(new ConversationWorkspaceController({ identity,
      hostDeviceId: host.deviceId, hostSigningPublicKey: host.publicKey, pairingEpoch: "pairing-1", hostEpoch: metadata.hostEpoch,
      transport: { send: envelope => protocol!.handleEnvelope(envelope) },
    }));
  }
  let firstRunId = "human-run";
  if (clients.length) {
    for (const client of clients) { await replicate(client, service); await client.selectConversation(MAIN); }
    firstRunId = (await clientPrompt(service, identities[0]!.deviceId, MAIN, "Please do a file task")).runId;
  } else await loggedPrompt(service, { commandId: "ask", subjectDigest: "b".repeat(64), conversationId: MAIN, senderDeviceId: "companion-host", userMessageId: "human", assistantMessageId: "companion-reply", runId: "human-run", text: "Please do a file task", harnessKind: "hermes", createdAtMs: 2000 });
  await service.waitForIdle();
  const turn = { version: 1, phase: "offered", role: "worker", deliveryId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", requestId: "bot:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", sessionId: "worker-session", sourceSessionId: "companion:companion-session", sourceConversationId: MAIN, sourceRunId: firstRunId, brief: "Create the requested file, verify it, preserve user restrictions." };
  const emit = (payload: NativeHarnessEvent) => { for (const listener of listeners) listener({ payload }); };
  const background = (info: object, kind = "agent_message_chunk", event: unknown = {}, text?: string) => {
    const current = { ...turn, ...info };
    emit({ kind: "background_turn", sessionId: current.sessionId, requestId: current.requestId, payload: { turn: current, kind, event, text } });
  };
  return { profileActivity, service, repository, prompts, admissions, results, errors, emit, background, clients, identities, models, turn };
}

it.each([{ status: "settled", profileId: "default" }, { status: "paused", profileId: "default" },
  { status: "settled", profileId: "research-paper-review" }] as const)("commits and acknowledges a $status stock native goal on $profileId without inventing a Kanban claim", async ({ status, profileId }) => {
  const f = await fixture(undefined, status === "paused" ? "interrupted" : "complete");
  const binding = { sessionId: "goal:stored-worker", nativeGoal: { version: 1, sessionId: "stored-worker", createdAt: 1791550000.125 },
    profileId, goalDeliveryId: "b".repeat(32) };
  for (const invalid of [
    { ...binding, nativeTaskId: "t_01234567", nativeRunId: 1 },
    { ...binding, nativeGoal: { ...binding.nativeGoal, createdAt: 0 } },
    { ...binding, sessionId: "goal:foreign-worker" },
    { ...binding, profileId: "assistant-companion" },
    { ...binding, profileId: "../research" },
  ]) f.background({ phase: "offered", ...invalid });
  await f.service.waitForIdle();
  expect(f.admissions).toHaveLength(0);
  expect(f.profileActivity).not.toHaveBeenCalled();
  f.background({ phase: "offered", ...binding });
  f.background({ phase: "offered", ...binding });
  await f.service.waitForIdle();
  expect(f.admissions).toHaveLength(1);
  expect(f.profileActivity).toHaveBeenCalledExactlyOnceWith({ conversationId: f.admissions[0]!.conversationId,
    sourceConversationId: f.turn.sourceConversationId, profileId });
  f.background({ phase: "finished", ...binding, ...f.admissions[0], status, text: status === "settled" ? "I verified the requested result." : "", error: status === "paused" ? "Vision is temporarily unavailable." : undefined });
  await f.service.waitForIdle();
  expect(f.results).toEqual([f.admissions[0]]);
  expect((await f.repository.getRun(f.admissions[0]!.runId))?.state).toBe(status === "paused" ? "interrupted" : "complete");
  expect((readThread(f.service, f.admissions[0]!.conversationId)).messages.at(-1)?.text)
    .toBe(status === "settled" ? "I verified the requested result." : "");
  const task = f.admissions[0]!;
  const text = status === "paused" ? "I couldn't verify the calendar because vision is rate-limited." : "I verified your result.";
  const notice: NativeHarnessEvent = { kind: "background_completion", requestId: "bot:result", sessionId: "companion:companion-session",
    payload: { version: 1, sessionId: "companion:companion-session", targetSessionId: "companion:companion-session",
      deliveryId: `hermes-profile:${status}`, rowId: 10, text, noticeId: "profile_result",
      workerResult: { deliveryId: f.turn.deliveryId, taskConversationId: task.conversationId, taskRunId: task.runId,
        sourceConversationId: f.turn.sourceConversationId, sourceRunId: f.turn.sourceRunId, sourceSessionId: f.turn.sourceSessionId } } };
  f.emit(notice); f.emit(notice); await f.service.waitForIdle();
  expect(f.errors).not.toHaveBeenCalled();
  const history = readThread(f.service, MAIN);
  expect(history.messages.filter(message => message.text === text)).toHaveLength(1);
  const reply = history.messages.find(message => message.text === text)!;
  expect(reply.parts.flatMap(part => part.kind === "text" ? part.resultReports ?? [] : [])).toEqual([]);
  expect(f.prompts).toHaveLength(1); expect(f.admissions).toHaveLength(1);
  await f.service.dispose();
});

it.each(["ollama", "cloudflare"] as const)("routes two clients through the host %s companion and delivers one attributed worker result", async provider => {
  const f = await fixture(provider);
  expect(f.prompts).toEqual(["companion:companion-session"]);
  const roles = await f.service.getAssistantRoleBindings();
  expect(roles.bindings?.worker).toMatchObject({ profileId: "default", harnessId: "hermes:companion-host:default", provider,
    role: "worker", model: f.models!.assignments.workers.model });
  expect(roles.bindings?.companion).toMatchObject({ owningDeviceId: "companion-host", profileId: "assistant-companion", provider,
    model: f.models!.assignments.conversation.model });
  expect(roles.bindings?.specialists).toBeUndefined();
  f.background({ phase: "offered" }, "agent_message_chunk");
  await f.service.waitForIdle();
  expect(f.errors).not.toHaveBeenCalled(); expect(f.admissions).toHaveLength(1);
  const task = f.admissions[0]!;
  f.background({ phase: "started", ...task }, "permission_request", { id: 7, params: { sessionId: "worker-session", toolCall: { toolCallId: "write", title: "Approve file edit", kind: "edit" }, options: [{ optionId: "allow_once", kind: "allow_once", name: "Allow" }] } });
  await f.service.waitForIdle();
  const approval = (await f.service.approvals()).find(c => c.conversationId === task.conversationId);
  expect(approval).toMatchObject({ permissionRequestId: "bot:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa:7", runId: "bot:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" });
  await replicate(f.clients[1]!, f.service);
  f.clients[1]!.store.setApprovals(await f.service.approvals());
  expect(f.clients[1]!.getSnapshot().projections[task.conversationId]?.approvals[0])
    .toMatchObject({ permissionRequestId: approval!.permissionRequestId, status: "pending" });
  await f.clients[1]!.decideApproval(approval!.permissionRequestId, "allow_once");
  await f.service.waitForIdle();
  expect(native.invoke).toHaveBeenCalledWith("assistant_desktop_harness_respond_permission", {
    requestId: 7, promptRequestId: "bot:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    decision: { outcome: "selected", optionId: "allow_once" },
  });
  await clientPrompt(f.service, f.identities[1]!.deviceId, MAIN, "What's your favorite song?");
  await f.service.waitForIdle(); expect(f.prompts).toEqual(["companion:companion-session", "companion:companion-session"]);
  const report = { assetId: "c".repeat(64), byteLength: 80, title: "findings.md" };
  f.background({ phase: "finished", ...task, status: "settled", text: "File created and verified.",
    nativeTaskId: "t_01234567", nativeRunId: 1, profileId: "default", goalDeliveryId: "b".repeat(32) },
    "tool_call_update", {sessionUpdate: "tool_call_update", toolCallId: `native-report:${f.turn.deliveryId}`,
      title: "Saved reports", status: "completed", resultReports: [report]});
  await f.service.waitForIdle();
  expect(f.results).toEqual([{ deliveryId: f.turn.deliveryId, sourceSessionId: f.turn.sourceSessionId,
    conversationId: task.conversationId, runId: task.runId }]);
  expect((await f.repository.listRecoverableRuns())).toHaveLength(0);
  expect((readThread(f.service, task.conversationId)).messages.at(-1)?.text).toBe("File created and verified.");
  const notice: NativeHarnessEvent = { kind: "background_completion", requestId: "bot:result", sessionId: "companion:companion-session", payload: { version: 1, sessionId: "companion:companion-session", targetSessionId: "companion:companion-session", deliveryId: "hermes-profile:result", rowId: 10, text: "Your file's ready!", noticeId: "profile_result",
    workerResult: {deliveryId: f.turn.deliveryId, taskConversationId: task.conversationId, taskRunId: task.runId,
      sourceConversationId: f.turn.sourceConversationId, sourceRunId: f.turn.sourceRunId, sourceSessionId: f.turn.sourceSessionId} } };
  const payload = notice.payload as {workerResult: {taskConversationId:string;sourceConversationId:string}};
  for (const altered of [{sourceConversationId: "foreign-chat"}, {taskConversationId: "foreign-task"}]) {
    f.emit({...notice, payload: {...notice.payload as object, workerResult: {...payload.workerResult, ...altered}}});
  }
  await f.service.waitForIdle();expect(f.errors).toHaveBeenCalledTimes(2);f.errors.mockClear();
  expect((readThread(f.service, MAIN)).messages.some(message => message.text === "Your file's ready!")).toBe(false);
  f.emit(notice); f.emit(notice); await f.service.waitForIdle();
  for (const client of f.clients) await replicate(client, f.service);
  const canonical = (readThread(f.service, MAIN)).messages;
  for (const client of f.clients) expect(client.getSnapshot().projections[MAIN]?.messages).toEqual(canonical);
  expect(canonical.filter(message => message.text === "Your file's ready!")).toHaveLength(1);
  expect(canonical.find(message => message.text === "Your file's ready!")?.parts).toEqual([
    expect.objectContaining({kind: "text", text: "Your file's ready!", resultReports: [report]})]);
  expect((await f.repository.getHarnessSession(MAIN, "hermes"))?.harnessSessionId).toBe("companion:companion-session");
  expect(f.errors).not.toHaveBeenCalled(); await f.service.dispose();
});

it.each(["host_restart", "worker_paused"] as const)("reconciles %s worker results after restart without re-executing admitted work", async interruption => {
  const f = await fixture();
  f.background({ sourceConversationId: "someone-else" }); await f.service.waitForIdle();
  expect(f.errors).toHaveBeenCalledTimes(1); expect(f.admissions).toHaveLength(0);
  expect(native.invoke).toHaveBeenCalledWith("assistant_desktop_harness_cancel", { requestId: "bot:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" });
  f.background({ phase: "offered" }); await f.service.waitForIdle(); expect(f.admissions).toHaveLength(1);
  const task = f.admissions[0]!;
  if (interruption === "worker_paused") {
    f.background({ phase: "finished", ...task, status: "paused", text: "" });
    await f.service.waitForIdle();
  }
  await f.service.dispose();
  f.errors.mockClear();
  const restarted = hostService({ log: turnLog(f.service), repository: f.repository, harness: new TauriHermesHarnessAdapter(() => "qwen3.5:0.8b"), hostDeviceId: "companion-host", onError: f.errors });
  await restarted.initialize(); await restarted.waitForIdle();
  expect((await f.repository.getRun(f.admissions[0]!.runId))?.state).toBe("interrupted");
  expect(f.prompts).toHaveLength(1); expect(f.admissions).toHaveLength(1);
  // Only native admission-backed observation can reconnect this projection.
  // Ordinary/foreign events cannot supply recovery authority.
  f.background({ phase: "started", ...task }); await restarted.waitForIdle();
  f.background({ phase: "started", ...task, recovery: "native_delivery_v1", sourceRunId: "foreign-run" });
  await restarted.waitForIdle();
  expect(f.errors).toHaveBeenCalledTimes(2);
  f.errors.mockClear();
  f.background({ phase: "started", ...task, recovery: "native_delivery_v1" });
  await restarted.waitForIdle();
  const recoveredReport = {assetId:"e".repeat(64),byteLength:65,title:"findings.md"};
  f.background({ phase: "finished", ...task, recovery: "native_delivery_v1", status: "settled",
    nativeTaskId:"t_01234567",nativeRunId:1,profileId:"default",goalDeliveryId:"b".repeat(32),
    text: "Original goal completed and verified after resume." }, "tool_call_update",
    {sessionUpdate:"tool_call_update",toolCallId:`native-report:${f.turn.deliveryId}`,title:"Saved reports",
      status:"completed",resultReports:[recoveredReport]});
  await restarted.waitForIdle();
  expect(await f.repository.getRun(task.runId))
    .toMatchObject({ state: "complete", errorCode: null });
  const history = readThread(f.service, task.conversationId);
  expect(history.messages).toHaveLength(2);
  expect(history.messages.at(-1)?.text).toBe("Original goal completed and verified after resume.");
  expect(history.messages.at(-1)?.parts.flatMap(part => part.kind === "tool" ? part.resultReports ?? [] : []))
    .toEqual([recoveredReport]);
  f.background({ phase: "started", ...task, recovery: "native_delivery_v1" });
  f.background({ phase: "finished", ...task, recovery: "native_delivery_v1", status: "settled", text: "Duplicate must not replace the outcome." });
  await restarted.waitForIdle();
  // A saved product result may have crashed before the native ACK. Repeated
  // admitted recovery resumes only that idempotent delivery, not task execution.
  f.background({ phase: "finished", ...task, recovery: "native_delivery_v1", status: "settled",
    nativeTaskId:"t_01234567",nativeRunId:1,profileId:"default",goalDeliveryId:"b".repeat(32),
    text: "Duplicate must not replace the outcome." });
  await restarted.waitForIdle();
  expect(f.results).toHaveLength(2);
  expect((readThread(f.service, task.conversationId)).messages).toEqual(history.messages);
  expect(f.errors).not.toHaveBeenCalled();
  expect(f.prompts).toHaveLength(1); expect(f.admissions).toHaveLength(1);
  await restarted.dispose();
});

it("cancels the worker through its owning request while leaving Teto available", async () => {
  const f = await fixture();
  f.background({ phase: "offered" }); await f.service.waitForIdle();
  const task = f.admissions[0]!;
  await f.service.cancelRun({ commandId: "cancel-worker", subjectDigest: "d".repeat(64), conversationId: task.conversationId,
    senderDeviceId: "companion-host", runId: task.runId, cancelledAtMs: Date.now() });
  await f.service.abortRunAfterCancellationAck(task.conversationId, task.runId);
  expect(native.invoke).toHaveBeenCalledWith("assistant_desktop_harness_cancel", { requestId: "bot:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" });
  f.background({ phase: "finished", ...task, status: "cancelled", text: "" }); await f.service.waitForIdle();
  expect((await f.repository.listRecoverableRuns())).toHaveLength(0);
  const cancelled = readThread(f.service, task.conversationId);
  f.background({ phase: "started", ...task, recovery: "native_delivery_v1" });
  f.background({ phase: "finished", ...task, recovery: "native_delivery_v1", status: "settled", text: "Late success after cancellation" });
  await f.service.waitForIdle();
  expect((readThread(f.service, task.conversationId)).messages).toEqual(cancelled.messages);
  expect(f.errors).not.toHaveBeenCalled();
  const roles = await f.service.getAssistantRoleBindings(); expect(roles.bindings?.enabled).toBe(true);
  await f.service.dispose();
});

it("keeps a paused attempt interrupted and adds nothing but its task report to the companion conversation", async () => {
  const f = await fixture();
  const before = readThread(f.service, MAIN);
  f.background({ phase: "offered" }); await f.service.waitForIdle();
  const task = f.admissions[0]!;
  f.background({ phase: "finished", ...task, status: "paused", text: "",
    nativeTaskId: "t_12345678", nativeRunId: 1, profileId: "default", goalDeliveryId: "b".repeat(32) });
  await f.service.waitForIdle();
  expect(await f.repository.getRun(task.runId))
    .toMatchObject({ state: "interrupted", errorCode: "worker_paused" });
  expect((readThread(f.service, MAIN)).messages.filter(message => !message.messageId.startsWith("task-report:"))).toEqual(before.messages);
  expect(f.errors).not.toHaveBeenCalled();
  await f.service.dispose();
});

it("projects a Hermes worker session as a task started in the parent thread and reported when it settles", async () => {
  const events: Array<Record<string, unknown>> = [];
  const f = await fixture(undefined, "complete", event => { events.push(event as Record<string, unknown>); });
  const binding = { sessionId: "goal:stored-worker", nativeGoal: { version: 1, sessionId: "stored-worker", createdAt: 1791550000.125 },
    profileId: "research-paper-review", goalDeliveryId: "b".repeat(32) };
  f.background({ phase: "offered", ...binding }); await f.service.waitForIdle();
  // The task names the user turn the source run answered and the Hermes profile that runs it.
  expect(events).toEqual([{ phase: "started", taskId: expect.stringMatching(/^[a-f0-9]{48}$/u), parentThreadId: MAIN,
    brief: "Create the requested file, verify it, preserve user restrictions.",
    userMessageId: expect.stringMatching(/^brief:[a-f0-9]{64}$/u), runId: f.admissions[0]!.runId, executorEpoch: expect.any(String),
    parentTurnId: "human", profileId: "research-paper-review" }]);
  expect(f.admissions[0]!.conversationId).toBe(`${MAIN}:task:${events[0]!.taskId as string}`);
  f.background({ phase: "finished", ...binding, ...f.admissions[0], status: "settled", text: "I verified the requested result." });
  await f.service.waitForIdle();
  expect(events).toHaveLength(2);
  expect(events[1]).toMatchObject({ phase: "finished", taskId: events[0]!.taskId, parentThreadId: MAIN, state: "complete",
    summary: "I verified the requested result." });
  expect(f.errors).not.toHaveBeenCalled();
  await f.service.dispose();
});

it("keeps the tool calls Hermes already committed when a worker's live result arrives after them", async () => {
  const f = await fixture();
  // Hermes' Bot Chat history can record the finished delivery before its live offer reaches the host.
  const digest = await conversationWorkspaceValueDigest({ deliveryId: f.turn.deliveryId });
  const taskId = digest.slice(0, 48);
  const conversationId = `${MAIN}:task:${taskId}`;
  const run = { conversationId, runId: f.turn.requestId, userMessageId: `brief:${digest}` };
  const execution = turnLog(f.service).execution;
  const executorEpoch = "epoch";
  await execution.recordTask!({ phase: "started", parentThreadId: MAIN, taskId, brief: f.turn.brief, ...run, executorEpoch });
  await execution.recordSettled!({ run: { ...run, state: "complete", errorCode: null }, reply: { messageId: `result:${digest}`,
    status: "final", text: "Three sources agree.", finishReason: "stop", parts: [
      { kind: "tool", partId: "tool-read", messageId: `result:${digest}`, ordinal: 0, status: "final", toolCallId: "read",
        toolId: "read_file", title: "read_file", toolStatus: "succeeded", summary: null, inputText: "{\"path\": \"notes.md\"}",
        resultText: "SOURCE", providerId: null, fabricAuditId: null },
      { kind: "text", partId: "text", messageId: `result:${digest}`, ordinal: 1, status: "final", text: "Three sources agree." }] } }, executorEpoch);
  f.background({ phase: "offered" }); await f.service.waitForIdle();
  f.background({ phase: "finished", ...f.admissions[0], status: "settled", text: "Three sources agree." });
  await f.service.waitForIdle();
  const reply = readThread(f.service, conversationId).messages.at(-1);
  expect(reply?.text).toBe("Three sources agree.");
  expect(reply?.parts.filter(part => part.kind === "tool")).toEqual([expect.objectContaining({ toolCallId: "read", resultText: "SOURCE" })]);
  expect(f.errors).not.toHaveBeenCalled();
  await f.service.dispose();
});

it("shows a teammate reply that only answers Hermes' delivery frame as unconfirmed, not finished", async () => {
  const f = await fixture();
  f.background({ phase: "offered" }); await f.service.waitForIdle();
  const task = f.admissions[0]!;
  const echo = "[quoted OUT-OF-BAND USER MESSAGE — a direct message from the user]\nGot it. I'll research this and report back.";
  f.background({ phase: "finished", ...task, status: "settled", text: echo }); await f.service.waitForIdle();
  expect(await f.repository.getRun(task.runId)).toMatchObject({ state: "interrupted", errorCode: "worker_outcome" });
  expect(readThread(f.service, task.conversationId).messages.at(-1)?.text).toBe(echo);
  expect(f.errors).not.toHaveBeenCalled();
  await f.service.dispose();
});

it("keeps a native goal's settled result complete even when its text quotes Hermes' frame", async () => {
  const f = await fixture();
  const binding = { sessionId: "goal:stored-worker", nativeGoal: { version: 1, sessionId: "stored-worker", createdAt: 1791550000.125 },
    profileId: "default", goalDeliveryId: "b".repeat(32) };
  f.background({ phase: "offered", ...binding }); await f.service.waitForIdle();
  f.background({ phase: "finished", ...binding, ...f.admissions[0], status: "settled",
    text: "Verified. The log quoted [quoted OUT-OF-BAND USER MESSAGE] once." });
  await f.service.waitForIdle();
  expect((await f.repository.getRun(f.admissions[0]!.runId))?.state).toBe("complete");
  expect(f.results).toHaveLength(1);
  await f.service.dispose();
});

it("marks a settled reply with Hermes' compaction counts and its later memory review", async () => {
  const f = await fixture();
  const notice = (payload: object, requestId = "human-run") =>
    f.emit({ kind: "turn_notice", sessionId: "companion:companion-session", requestId, payload });
  notice({ notice: "compaction", kind: "summarize", reason: "pre_api", beforeTokens: 182_400, afterTokens: 41_200 });
  notice({ notice: "memory", text: "\u{1F4BE} Self-improvement review: Memory updated \u00B7 User profile updated" });
  notice({ notice: "memory", text: "Another turn's review" }, "other-run");
  notice({ notice: "compaction", kind: "prune_tool_results", beforeTokens: "lots" });
  await f.service.waitForIdle();
  const reply = readThread(f.service, MAIN).messages.find(message => message.messageId === "companion-reply");
  expect(reply?.text).toBe("Hey, Morgan.");
  expect(reply?.parts.flatMap(part => part.kind === "status" ? [part.statusLabel] : [])).toEqual([
    "Context compacted \u00B7 182K \u2192 41K tokens", "Memory updated \u00B7 User profile updated", "Old tool results trimmed"]);
  expect(f.errors).not.toHaveBeenCalled();
  await f.service.dispose();
});
