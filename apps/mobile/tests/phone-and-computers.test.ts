/**
 * The phone as a client of the computers that run Hermes and the models. Both
 * sides are the shipped code over the real history store; see
 * `support/phoneAndComputers.ts` for what is simulated.
 *
 * Needs the Rust store bridge: `pnpm test:phone` builds it and runs this file, and
 * fails if it is missing. A plain `pnpm test` without it skips.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { replicaHarnessAvailable, replicaHarnessPath } from "./support/agentThreadReplica.js";
import { ACCOUNT_ID, DEFAULT_AGENT_ID, createAccount, type Account } from "./support/phoneAndComputers.js";
import { MobileBrowserMeshChat } from "../src/browserMeshChat.js";
import { memoryStore } from "../../../packages/core/tests/support/linked-devices.js";

const current = vi.hoisted(() => ({ account: undefined as undefined | { phonePlane(config: never): unknown } }));
vi.mock("@assistant/core/browser", async importOriginal => ({
  ...await importOriginal<typeof import("@assistant/core/browser")>(),
  createAssistantBrowserOpenRtcControlPlane: (config: never) => current.account!.phonePlane(config),
}));

if (process.env.ASSISTANT_REQUIRE_REPLICA_HARNESS === "1" && !replicaHarnessAvailable) {
  throw new Error(`The history store bridge is not built: ${replicaHarnessPath}`);
}

const WAIT = { timeout: 10_000, interval: 20 };
const phones: MobileBrowserMeshChat[] = [];
let account: Account | undefined;
let kept = memoryStore();

function openPhone(): MobileBrowserMeshChat {
  const phone = new MobileBrowserMeshChat({
    apiKey: "pk_test", auth: { getAssertion: async () => "assertion" } as never, principalId: ACCOUNT_ID, deviceId: "phone",
    displayName: "Phone", deviceEnrollmentPersistence: account!.persistence, replicatedHistory: { invoke: account!.phoneInvoke as never }, fileStore: kept.store,
  });
  phones.push(phone);
  return phone;
}

async function signIn(...computers: string[]) {
  account = await createAccount(computers);
  kept = memoryStore();
  current.account = account as never;
  for (const computer of computers) await account.connectPhone(computer);
  const phone = openPhone();
  await phone.start();
  await vi.waitFor(() => expect(phone.view().enrollmentStatus).toBe("enrolled"), WAIT);
  await vi.waitFor(async () => expect(await phone.openAssistantConversation()).toBe(true), WAIT);
  return { account, phone };
}

const phoneThread = (phone: MobileBrowserMeshChat) => account!.thread(phone.replicatedHistory!.transcript(DEFAULT_AGENT_ID));
const asked = (text: string, executorDeviceId: string) => ({ role: "user", text, executorDeviceId });
const answered = (text: string, computer: string) => ({ role: "assistant", text: `${computer} says: done with "${text}"`, executorDeviceId: computer });

afterEach(async () => {
  for (const phone of phones.splice(0)) await phone.stop();
  const failures = account?.failures ?? [];
  await account?.close();
  account = undefined;
  expect(failures).toEqual([]);
});

describe.skipIf(!replicaHarnessAvailable)("a phone and the computers that host its models", () => {
  it("connects by signing in, then shows the computer's models, profiles and a reply as it is written", async () => {
    const { account, phone } = await signIn("desk");
    const desk = account.computer("desk");

    expect((await phone.hostModelCatalog()).connections[0]).toMatchObject({ kind: "local", models: [{ model: "desk-model", ready: true }] });
    await phone.refreshHarnessFleet(true);
    expect(Object.values(phone.view().harnessFleet.harnesses)).toMatchObject([{ hostDeviceId: "desk", selectedModel: "desk-model" }]);
    const profiles = async (store: { profileTemplates(): Promise<unknown[]> }) => JSON.stringify(await store.profileTemplates());
    await vi.waitFor(async () => expect(await profiles(phone.profileReplica!.store)).toBe(await profiles(desk.history.store)), WAIT);
    expect((await desk.history.store.profileTemplates()).length).toBeGreaterThan(0);

    let finish!: () => void;
    desk.hermes.hold = new Promise<void>(resolve => { finish = resolve; });
    expect(await phone.sendConversationPrompt("plan my day", DEFAULT_AGENT_ID)).toEqual({ queued: false });
    await vi.waitFor(() => expect(phone.view().workspace?.projections[DEFAULT_AGENT_ID]?.streaming.map(stream => stream.text)).toEqual(["desk says"]), WAIT);
    finish();
    await vi.waitFor(async () => expect(await phoneThread(phone)).toEqual([asked("plan my day", "desk"), answered("plan my day", "desk")]), WAIT);
    expect(desk.hermes.prompts).toEqual(["plan my day"]);
    // The computer shows the same conversation.
    expect(await account.thread(desk.history.transcript(DEFAULT_AGENT_ID))).toEqual(await phoneThread(phone));
  }, 60_000);

  it("asks a failed prompt again in its place, on the phone and on the computer", async () => {
    const { account, phone } = await signIn("desk");
    const desk = account.computer("desk");
    const failedReply = () => phone.view().workspace?.projections[DEFAULT_AGENT_ID]?.messages.find(message => message.status === "error");
    desk.hermes.failing = true;
    await phone.sendConversationPrompt("plan my day", DEFAULT_AGENT_ID);
    await vi.waitFor(() => expect(failedReply()).toBeDefined(), WAIT);

    desk.hermes.failing = false;
    await phone.retryConversationResponse(failedReply()!.messageId, DEFAULT_AGENT_ID);
    const conversation = [asked("plan my day", "desk"), answered("plan my day", "desk")];
    await vi.waitFor(async () => expect(await phoneThread(phone)).toEqual(conversation), WAIT);
    await vi.waitFor(async () => expect(await account.thread(desk.history.transcript(DEFAULT_AGENT_ID))).toEqual(conversation), WAIT);
    expect(desk.hermes.prompts).toEqual(["plan my day", "plan my day"]);
  }, 60_000);

  it("shows what Hermes wants to run and runs it only after the phone allows it", async () => {
    const { account, phone } = await signIn("desk");
    const desk = account.computer("desk");
    await phone.sendConversationPrompt("delete my old notes", DEFAULT_AGENT_ID);
    await vi.waitFor(() => expect(phone.view().approvals).toMatchObject([{ hostDeviceId: "desk", command: "rm old-notes.txt" }]), WAIT);
    expect(desk.hermes.decisions).toEqual([]);

    await phone.decideApproval(phone.view().approvals[0]!.permissionRequestId, "allow_once");
    await vi.waitFor(async () => expect((await phoneThread(phone)).at(-1)).toEqual(answered("delete my old notes", "desk")), WAIT);
    expect(desk.hermes.decisions).toEqual([{ outcome: "selected", optionId: "allow_once" }]);
    expect(phone.view().approvals).toEqual([]);
    expect(await desk.history.store.approvalRegisters(DEFAULT_AGENT_ID)).toMatchObject([{ status: "applied", decidedByDeviceId: "phone" }]);
  }, 60_000);

  it("shows the exact files Avatar wants to change, and the first answer from any device counts", async () => {
    const { account, phone } = await signIn("desk");
    const desk = account.computer("desk");
    const service = desk.assembly.service;
    let finish!: () => void;
    desk.hermes.hold = new Promise<void>(resolve => { finish = resolve; });
    await phone.sendConversationPrompt("move the lease", DEFAULT_AGENT_ID);
    await vi.waitFor(() => expect(desk.hermes.prompts).toHaveLength(1), WAIT);
    const waiting = (id: string) => ({ allowSession: false, allowAlways: false, permissionRequestId: `self-config:${id}`, title: "Move this file?", description: "No other file is replaced.", command: "Move: C:\\Docs\\lease.txt → C:\\Docs\\Taxes\\lease.txt\nOn: desk" });
    const answers: unknown[] = [];
    const answer = async (id: string, allow: boolean) => { answers.push([id, allow]); };

    await service.syncHostApprovals([waiting("a")], answer);
    await vi.waitFor(() => expect(phone.view().approvals).toMatchObject([{ title: "Move this file?", command: waiting("a").command, allowSession: false, allowAlways: false }]), WAIT);
    await phone.decideApproval("self-config:a", "allow_once");
    await vi.waitFor(() => expect(answers).toEqual([["self-config:a", true]]), WAIT);
    await service.syncHostApprovals([], answer);

    // Answered at the computer: it closes on the phone without asking Avatar again.
    await service.syncHostApprovals([waiting("b")], answer);
    await vi.waitFor(() => expect(phone.view().approvals).toMatchObject([{ permissionRequestId: "self-config:b" }]), WAIT);
    await service.syncHostApprovals([], answer);
    await vi.waitFor(() => expect(phone.view().approvals).toEqual([]), WAIT);
    expect(answers).toHaveLength(1);
    expect(desk.hermes.decisions).toEqual([]);
    finish();
    await vi.waitFor(async () => expect((await phoneThread(phone)).at(-1)).toEqual(answered("move the lease", "desk")), WAIT);
    const registers = await desk.history.store.approvalRegisters(DEFAULT_AGENT_ID);
    expect(registers.map(({ permissionRequestId, status }) => [permissionRequestId, status]).sort()).toEqual([["self-config:a", "applied"], ["self-config:b", "expired"]]);
  }, 60_000);

  it("saves a file from the computer that has it, and stops when that computer removes the phone or turns file search off", async () => {
    const { account, phone } = await signIn("desk", "laptop");
    const { shared } = account.computer("laptop");
    const lease = new Uint8Array(300_000).map((_, index) => index % 251);
    shared.files.set("f1", { name: "Lease 2026.pdf", bytes: lease });
    await vi.waitFor(async () => expect(await account.phoneAccess("laptop")).toMatchObject({ deviceId: "phone" }), WAIT);

    // The desk answers in chat; the laptop has the file.
    const seen: number[] = [];
    expect(await phone.files!.fetch("laptop", "f1", received => seen.push(received))).toMatchObject({ name: "Lease 2026.pdf", folder: "Downloads" });
    expect(Buffer.compare(kept.saved.get("Lease 2026.pdf")!, lease)).toBe(0);
    expect(seen.at(-1)).toBe(lease.length);
    expect(await phone.files!.preview("laptop", "f1", "lease")).toEqual({ excerpt: "Lease 2026.pdf" });
    expect(shared.asked).toEqual(["phone offer", "phone preview"]);

    shared.searchOn = false;
    await expect(phone.files!.fetch("laptop", "f1")).rejects.toThrow("File search is off on this computer.");
    shared.searchOn = true;
    await account.revokePhone("laptop");
    await expect(phone.files!.fetch("laptop", "f1")).rejects.toThrow("not allowed");
    expect(shared.asked).toHaveLength(2);
    await account.disconnectPhone("desk");
    await expect(phone.files!.fetch("desk", "f1")).rejects.toThrow();
    account.failures.length = 0;
  }, 60_000);

  it("keeps a message written out of reach and sends it once when the computer is back", async () => {
    const { account, phone } = await signIn("desk");
    const desk = account.computer("desk");
    await account.disconnectPhone("desk");
    expect(await phone.sendConversationPrompt("remember the milk", DEFAULT_AGENT_ID)).toEqual({ queued: true });
    expect(await phoneThread(phone)).toEqual([asked("remember the milk", "desk")]);
    expect(desk.hermes.prompts).toEqual([]);

    await account.connectPhone("desk");
    await vi.waitFor(async () => expect(await phoneThread(phone)).toEqual([asked("remember the milk", "desk"), answered("remember the milk", "desk")]), WAIT);
    // A second drop and return must not run it again.
    await account.disconnectPhone("desk");
    await account.connectPhone("desk");
    expect(await phone.sendConversationPrompt("and bread", DEFAULT_AGENT_ID)).toEqual({ queued: false });
    await vi.waitFor(async () => expect((await phoneThread(phone)).at(-1)).toEqual(answered("and bread", "desk")), WAIT);
    expect(desk.hermes.prompts).toEqual(["remember the milk", "and bread"]);
  }, 60_000);

  it("catches up on what was said at the computer, and still shows it after a relaunch with no connection", async () => {
    const { account, phone } = await signIn("desk");
    const desk = account.computer("desk");
    await account.disconnectPhone("desk");
    await desk.assembly.service.submitLocalTurn(DEFAULT_AGENT_ID, "typed at the desk");
    await desk.assembly.service.waitForIdle();
    expect(await phoneThread(phone)).toEqual([]);
    await account.connectPhone("desk");
    const conversation = [asked("typed at the desk", "desk"), answered("typed at the desk", "desk")];
    await vi.waitFor(async () => expect(await phoneThread(phone)).toEqual(conversation), WAIT);

    await account.disconnectPhone("desk");
    await phone.stop();
    const relaunched = openPhone();
    await relaunched.start();
    expect(relaunched.view().enrolledHostDeviceId).toBe("desk");
    expect(await phoneThread(relaunched)).toEqual(conversation);
  }, 60_000);

  it("syncs a paired phone while the computer has not answered its enrollment refresh yet", async () => {
    const { account, phone } = await signIn("desk");
    const desk = account.computer("desk");
    await account.disconnectPhone("desk");
    await desk.assembly.service.submitLocalTurn(DEFAULT_AGENT_ID, "typed at the desk");
    await desk.assembly.service.waitForIdle();

    let answer!: () => void;
    desk.holdEnrollment = new Promise<void>(resolve => { answer = resolve; });
    await account.connectPhone("desk");
    await vi.waitFor(() => expect(phone.view().workspaceStatus).toBe("current"), WAIT);
    const first = [asked("typed at the desk", "desk"), answered("typed at the desk", "desk")];
    await vi.waitFor(async () => expect(await phoneThread(phone)).toEqual(first), WAIT);
    expect(await phone.sendConversationPrompt("from the phone", DEFAULT_AGENT_ID)).toEqual({ queued: false });
    const both = [...first, asked("from the phone", "desk"), answered("from the phone", "desk")];
    await vi.waitFor(async () => expect(await phoneThread(phone)).toEqual(both), WAIT);

    // The late answer changes nothing: what was sent before it stays valid.
    answer();
    desk.holdEnrollment = undefined;
    await phone.sendConversationPrompt("after the answer", DEFAULT_AGENT_ID);
    await vi.waitFor(async () => expect(await phoneThread(phone)).toEqual([...both, asked("after the answer", "desk"), answered("after the answer", "desk")]), WAIT);
    expect(phone.view()).toMatchObject({ workspaceStatus: "current", enrollmentStatus: "enrolled" });
  }, 60_000);

  it("gives a revoked phone nothing before the refusal arrives, and stops its sync when it does", async () => {
    const { account, phone } = await signIn("desk");
    const desk = account.computer("desk");
    await account.disconnectPhone("desk");
    await account.revokePhone("desk");
    await desk.assembly.service.submitLocalTurn(DEFAULT_AGENT_ID, "typed at the desk");
    await desk.assembly.service.waitForIdle();

    let answer!: () => void;
    desk.holdEnrollment = new Promise<void>(resolve => { answer = resolve; });
    await account.connectPhone("desk");
    // The phone does not know yet, so it asks; the computer refuses each request by its own record.
    await vi.waitFor(() => expect(account.failures.length).toBeGreaterThan(0), WAIT);
    await phone.sendConversationPrompt("before the refusal", DEFAULT_AGENT_ID).catch(() => undefined);
    expect(desk.hermes.prompts).toEqual(["typed at the desk"]);
    expect(JSON.stringify(await phoneThread(phone))).not.toContain("typed at the desk");

    answer();
    desk.holdEnrollment = undefined;
    await vi.waitFor(() => expect(phone.view()).toMatchObject({ workspaceStatus: "error", enrollmentStatus: "error",
      connectionMessage: expect.stringMatching(/access was revoked/i) }), WAIT);
    expect(desk.hermes.prompts).toEqual(["typed at the desk"]);
    expect(JSON.stringify(await phoneThread(phone))).not.toContain("typed at the desk");
    for (const failure of account.failures.splice(0)) {
      expect((failure as Error).message).toMatch(/does not have a current pairing|Replication peer is unavailable/);
    }

    expect(await account.allowPhone("desk")).toEqual({ restored: true });
    await account.disconnectPhone("desk");
    await account.connectPhone("desk");
    await vi.waitFor(() => expect(phone.view()).toMatchObject({ workspaceStatus: "current", enrollmentStatus: "enrolled" }), WAIT);
    await vi.waitFor(async () => expect(JSON.stringify(await phoneThread(phone))).toContain("typed at the desk"), WAIT);
  }, 60_000);

  it("moves to the laptop while the desktop is off, in the same conversation, and back when it returns", async () => {
    const { account, phone } = await signIn("desk", "laptop");
    await phone.sendConversationPrompt("first", DEFAULT_AGENT_ID);
    await vi.waitFor(async () => expect((await phoneThread(phone)).at(-1)).toEqual(answered("first", "desk")), WAIT);

    await account.disconnectPhone("desk");
    await vi.waitFor(() => expect(phone.view()).toMatchObject({ enrolledHostDeviceId: "laptop", enrollmentStatus: "enrolled" }), WAIT);
    expect((await phone.hostModelCatalog()).connections[0]!.models).toMatchObject([{ model: "laptop-model" }]);
    expect(await phone.sendConversationPrompt("second", DEFAULT_AGENT_ID)).toEqual({ queued: false });
    await vi.waitFor(async () => expect((await phoneThread(phone)).at(-1)).toEqual(answered("second", "laptop")), WAIT);

    await account.connectPhone("desk");
    await vi.waitFor(() => expect(phone.view()).toMatchObject({ enrolledHostDeviceId: "desk", enrollmentStatus: "enrolled" }), WAIT);
    await phone.sendConversationPrompt("third", DEFAULT_AGENT_ID);
    await vi.waitFor(async () => expect(await phoneThread(phone)).toEqual([
      asked("first", "desk"), answered("first", "desk"), asked("second", "laptop"), answered("second", "laptop"),
      asked("third", "desk"), answered("third", "desk"),
    ]), WAIT);
    // Both computers hold the whole conversation too, including the part the other one answered.
    for (const computer of ["desk", "laptop"]) {
      await vi.waitFor(async () => expect(await account.thread(account.computer(computer).history.transcript(DEFAULT_AGENT_ID)))
        .toEqual(await phoneThread(phone)), WAIT);
    }
    expect(account.computer("desk").hermes.prompts).toEqual(["first", "third"]);
    expect(account.computer("laptop").hermes.prompts).toEqual(["second"]);
  }, 60_000);

  it("stops at once when the user revokes it, says why, and catches up when it is allowed again", async () => {
    const { account, phone } = await signIn("desk", "laptop");
    const desk = account.computer("desk");
    await phone.sendConversationPrompt("first", DEFAULT_AGENT_ID);
    await vi.waitFor(async () => expect((await phoneThread(phone)).at(-1)).toEqual(answered("first", "desk")), WAIT);
    await vi.waitFor(async () => expect(await account.phoneAccess("laptop")).toMatchObject({ deviceId: "phone" }), WAIT);

    await account.disconnectPhone("desk");
    await account.disconnectPhone("laptop");
    await account.revokePhone("desk");
    // The other computer of the account ends the access too, without being asked.
    await desk.assembly.protocol.replicaPeerReady("laptop");
    await vi.waitFor(async () => expect((await account.phoneAccess("laptop"))?.revokedAt).toEqual(expect.any(String)), WAIT);
    await account.connectPhone("desk");
    await vi.waitFor(() => expect(phone.view().connectionMessage).toMatch(/access was revoked.*Allow access again/i), WAIT);
    await phone.sendConversationPrompt("second", DEFAULT_AGENT_ID).catch(() => undefined);
    await desk.assembly.service.submitLocalTurn(DEFAULT_AGENT_ID, "typed at the desk");
    await desk.assembly.service.waitForIdle();
    expect(desk.hermes.prompts).toEqual(["first", "typed at the desk"]);
    expect(JSON.stringify(await phoneThread(phone))).not.toContain("typed at the desk");
    // The computers turned away what the phone still sent them, and nothing else went wrong.
    for (const failure of account.failures.splice(0)) {
      expect((failure as Error).message).toMatch(/does not have a current pairing|Replication peer is unavailable/);
    }

    expect(await account.allowPhone("desk")).toEqual({ restored: true });
    await account.disconnectPhone("desk");
    await account.connectPhone("desk");
    await vi.waitFor(() => expect(phone.view()).toMatchObject({ enrolledHostDeviceId: "desk", enrollmentStatus: "enrolled" }), WAIT);
    await vi.waitFor(async () => expect(await phone.openAssistantConversation()).toBe(true), WAIT);
    await phone.sendConversationPrompt("third", DEFAULT_AGENT_ID);
    await vi.waitFor(async () => expect(await phoneThread(phone)).toContainEqual(answered("third", "desk")), WAIT);
    expect(JSON.stringify(await phoneThread(phone))).toContain("typed at the desk");
    await vi.waitFor(async () => expect((await account.phoneAccess("laptop"))?.revokedAt ?? null).toBeNull(), WAIT);
  }, 60_000);

  it("moves to a computer it can reach when its lists only name computers that are gone", async () => {
    const { account, phone } = await signIn("desk", "laptop");
    await account.computer("desk").history.store.putModelConfig({ configId: "default", name: "Default",
      entries: [{ kind: "local", deviceId: "desk", engine: "llamacpp", model: "desk-model" }] });
    await account.computer("desk").assembly.protocol.replicaLocalCommitted();
    await vi.waitFor(async () => expect(await phone.profileReplica!.store.modelConfigs())
      .toMatchObject([{ configId: "default", entries: [{ deviceId: "desk" }] }]), WAIT);

    // Merely switched off: the phone keeps waiting for the computer that runs its model.
    await account.disconnectPhone("desk");
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(phone.view().enrolledHostDeviceId).toBe("desk");

    await account.forgetComputer("desk");
    await vi.waitFor(() => expect(phone.view()).toMatchObject({ enrolledHostDeviceId: "laptop", enrollmentStatus: "enrolled" }), WAIT);
    expect(await phone.sendConversationPrompt("anyone there", DEFAULT_AGENT_ID)).toEqual({ queued: false });
    await vi.waitFor(async () => expect((await phoneThread(phone)).at(-1)).toEqual(answered("anyone there", "laptop")), WAIT);
  }, 60_000);
});
