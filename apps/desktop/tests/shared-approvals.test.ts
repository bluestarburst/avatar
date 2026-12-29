// @vitest-environment happy-dom
// Approvals no harness prompt owns: changes agents asked `avatar` to make, and a teammate's own turn.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DEFAULT_AGENT_ID, InMemoryExecutorStore, openApproval, type DecideApprovalInput } from "@assistant/core/conversation";
import type { HarnessAdapter, HarnessBackgroundTurn, HarnessEvent, TeammateApproval } from "@assistant/adapters";
const native = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: native.invoke }));
import type { ConversationHostService, HeldApproval } from "../src/conversationHostService.js";
import { heldSelfConfigApprovals } from "../src/selfConfigApprovals.js";
import { TauriHermesHarnessAdapter } from "../src/tauriBridge.js";
import { hostService, loggedPrompt, turnLog } from "./support/turnLog.js";

const SESSION = "profile/assistant-companion/bot-chat";
const open = async (service: ConversationHostService) => (await service.approvals()).filter(openApproval);
const services: ConversationHostService[] = [];
beforeEach(() => Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {}, configurable: true }));
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(services.splice(0).map(service => service.dispose()));
  native.invoke.mockReset();
  Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
});

/** A host whose Assistant reply keeps running until `finish()`. */
async function host(extra: Partial<HarnessAdapter> = {}) {
  let finish!: () => void;
  const finished = new Promise<void>(resolve => { finish = resolve; });
  const respondToPermission = vi.fn(async () => undefined);
  const answer = vi.fn(async (_id: string, _allow: boolean) => undefined);
  const harness = {
    metadata: { id: "hermes-test", name: "Hermes Test", version: "1", hosting: "desktop",
      capabilities: { sessions: true, streaming: true, cancellation: true, permissions: true, tools: true } },
    start: async () => undefined, stop: async () => finish(), cancel: async () => finish(),
    status: async () => ({ state: "ready" }), health: async () => ({ state: "ready" }),
    createSession: async () => SESSION, loadSession: async () => ({ sessionId: SESSION }),
    listSessions: async () => [{ sessionId: SESSION }],
    async *prompt(sessionId: string, { requestId }: { requestId: string }, signal: AbortSignal): AsyncIterable<HarnessEvent> {
      signal.addEventListener("abort", finish);
      await finished;
      yield { kind: "complete", sessionId, requestId, text: "Done." };
    },
    respondToPermission, ...extra,
  } as unknown as HarnessAdapter;
  const repository = new InMemoryExecutorStore();
  await repository.initialize("desktop-1");
  await repository.saveHarnessSession({ conversationId: DEFAULT_AGENT_ID, adapterId: "hermes-test", harnessKind: "hermes",
    harnessSessionId: SESSION, cwd: "/workspace", state: "active", updatedAtMs: 1_000, botHistoryAfterSeq: 0 });
  const service = hostService({ repository, harness, hostDeviceId: "desktop-1" });
  services.push(service);
  await service.initialize();
  const ask = async () => {
    await loggedPrompt(service, { commandId: "ask", subjectDigest: "b".repeat(64), conversationId: DEFAULT_AGENT_ID,
      senderDeviceId: "phone", userMessageId: "user", assistantMessageId: "reply", runId: "run", text: "Do it",
      harnessKind: "hermes", createdAtMs: 2_000 });
    await vi.waitFor(async () => expect((await repository.getRun("run"))?.state).toBe("running"));
  };
  return { service, finish, ask, respondToPermission, answer };
}

/** Let the host poll again until `check` holds. Writing a card also waits on real digests, not only on the clock. */
async function polledUntil(check: () => Promise<void>) {
  for (let polls = 0; ; polls += 1) {
    await vi.advanceTimersByTimeAsync(2_000);
    await new Promise(resolve => setImmediate(resolve));
    try { return await check(); } catch (error) { if (polls === 20) throw error; }
  }
}

async function answerFromPhone(service: ConversationHostService, decision: DecideApprovalInput["decision"], commandId = "decide") {
  const approval = (await open(service))[0]!;
  return service.decideApproval({ commandId, subjectDigest: "c".repeat(64), conversationId: approval.conversationId,
    runId: approval.runId, permissionRequestId: approval.permissionRequestId, approvalSubjectDigest: approval.approvalSubjectDigest,
    senderDeviceId: "phone", decision, decidedAtMs: Date.now() }, { outcome: "selected", optionId: decision });
}

const [change] = heldSelfConfigApprovals([{ id: "7", title: "Delete a message", detail: "Avatar wants to delete a message.",
  command: "avatar messages delete 12", summary: [{ label: "Chat", value: "Avatar" }] }]) as [HeldApproval];

it.each([["allow_once", true], ["deny_once", false]] as const)("takes %s from a phone for a change this computer holds", async (decision, allow) => {
  const f = await host();
  await f.ask();
  await f.service.syncHostApprovals([change], f.answer);
  expect(await open(f.service)).toEqual([expect.objectContaining({ permissionRequestId: "self-config:7", runId: "run",
    status: "pending", command: "avatar messages delete 12", description: "Avatar wants to delete a message.\nChat: Avatar" })]);
  await answerFromPhone(f.service, decision);
  expect(f.answer).toHaveBeenCalledExactlyOnceWith("self-config:7", allow);
  expect(f.respondToPermission).not.toHaveBeenCalled();
  // An answered request is history: nothing still waits, and the next poll does not cancel it.
  expect(await open(f.service)).toEqual([]);
  await f.service.syncHostApprovals([], f.answer);
  expect(turnLog(f.service).approvals.get("self-config:7")?.status).toBe("applied");
});

it("closes the phone's card when the change was answered here or expired", async () => {
  const f = await host();
  await f.ask();
  await f.service.syncHostApprovals([change], f.answer);
  await f.service.syncHostApprovals([change], f.answer);
  expect(turnLog(f.service).approvalWrites).toHaveLength(1);
  await f.service.syncHostApprovals([], f.answer);
  expect(turnLog(f.service).approvals.get("self-config:7")?.status).toBe("expired");
  expect(f.answer).not.toHaveBeenCalled();
});

it("asks only on this computer while no reply is running", async () => {
  const f = await host();
  await f.service.syncHostApprovals([change], f.answer);
  expect(await open(f.service)).toEqual([]);
  // The reply that starts while the change still waits shows it.
  await f.ask();
  await f.service.syncHostApprovals([change], f.answer);
  expect(await open(f.service)).toHaveLength(1);
});

it("shows what a working teammate waits on in its task thread, and answers it there", async () => {
  let offer!: (turn: HarnessBackgroundTurn) => void | Promise<void>;
  let waiting: TeammateApproval[] = [];
  const readTeammateApprovals = vi.fn(async () => waiting);
  const f = await host({ readTeammateApprovals,
    subscribeBackgroundTurns: async listener => { offer = listener; return () => {}; } });
  await f.ask();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const deliveryId = "a".repeat(64);
  await offer({ version: 1, phase: "offered", role: "worker", deliveryId, requestId: `bot:${deliveryId}`,
    sessionId: `bot-dm:builder:${deliveryId}`, sourceSessionId: SESSION, sourceConversationId: DEFAULT_AGENT_ID,
    sourceRunId: "run", brief: "Clean the folder", profileId: "builder" });
  await vi.advanceTimersByTimeAsync(2_000);
  expect(readTeammateApprovals).toHaveBeenLastCalledWith([{ deliveryId, profileId: "builder" }]);
  expect(await open(f.service)).toEqual([]);

  const request = { deliveryId, permissionRequestId: "hermes-teammate-approval:p1", title: "Tool approval",
    description: "recursive delete", command: "rm -r build", allowSession: true, allowAlways: false };
  waiting = [request];
  await polledUntil(async () => expect(await open(f.service)).toEqual([expect.objectContaining({
    permissionRequestId: request.permissionRequestId, runId: `bot:${deliveryId}`, command: "rm -r build",
    allowSession: true, status: "pending" })]));
  // A gateway that cannot answer says nothing about what it holds.
  readTeammateApprovals.mockClear().mockRejectedValueOnce(new Error("busy"));
  await polledUntil(async () => expect(readTeammateApprovals.mock.calls.length).toBeGreaterThan(1));
  expect(await open(f.service)).toHaveLength(1);

  await answerFromPhone(f.service, "allow_session");
  expect(f.respondToPermission).toHaveBeenCalledExactlyOnceWith(request.permissionRequestId, { outcome: "selected", optionId: "allow_session" });
  waiting = [{ ...request, permissionRequestId: "hermes-teammate-approval:p2" }];
  await polledUntil(async () => expect(await open(f.service)).toHaveLength(1));
  waiting = [];
  await polledUntil(async () => expect(await open(f.service)).toEqual([]));
  expect(turnLog(f.service).approvals.get("hermes-teammate-approval:p2")?.status).toBe("expired");
});

it("answers exactly the teammate request that was read, and reports one that is gone", async () => {
  const deliveryId = "a".repeat(64);
  let answer: object = { status: "ok" };
  native.invoke.mockImplementation(async (_command, args) => args?.body?.operation === "bot_approvals_read"
    ? { status: "ok", botApprovals: [{ deliveryId, profileId: "builder", promptId: "p1", generation: 3, command: "rm -r build",
      description: "recursive delete", choices: ["once", "session", "deny"] }] }
    : args?.body?.operation === "bot_approval_answer" ? answer : { status: "ok" });
  const adapter = new TauriHermesHarnessAdapter(() => "fixture-model");
  const [request] = await adapter.readTeammateApprovals([{ deliveryId, profileId: "builder" }]);
  expect(request).toMatchObject({ deliveryId, command: "rm -r build", allowSession: true, allowAlways: false });
  await adapter.respondToPermission(request!.permissionRequestId, { outcome: "selected", optionId: "deny_once" });
  expect(native.invoke.mock.calls.at(-1)?.[1].body).toEqual({ operation: "bot_approval_answer", deliveryId, profileId: "builder",
    promptId: "p1", generation: 3, choice: "deny" });
  answer = { status: "conflict" };
  await expect(adapter.respondToPermission(request!.permissionRequestId, { outcome: "selected", optionId: "allow_once" })).rejects.toThrow("did not confirm");
  await expect(adapter.respondToPermission("hermes-teammate-approval:other", { outcome: "selected", optionId: "allow_once" })).rejects.toThrow("no longer waits");
});
