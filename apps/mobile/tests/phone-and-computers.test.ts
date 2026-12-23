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

function openPhone(): MobileBrowserMeshChat {
  const phone = new MobileBrowserMeshChat({
    apiKey: "pk_test", auth: { getAssertion: async () => "assertion" } as never, principalId: ACCOUNT_ID, deviceId: "phone",
    displayName: "Phone", deviceEnrollmentPersistence: account!.persistence, replicatedHistory: { invoke: account!.phoneInvoke as never },
  });
  phones.push(phone);
  return phone;
}

async function signIn(...computers: string[]) {
  account = await createAccount(computers);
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
});
