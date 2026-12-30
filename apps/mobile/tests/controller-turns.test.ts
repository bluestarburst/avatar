import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_AGENT_ID, mainThreadId, transcriptMessages, type ReplicatedTranscript } from "@assistant/core/conversation";
import { agentPromptSubmission } from "../src/agentPrompt.js";
import { accountWorkspaceId, ControllerTurns } from "../src/controllerTurns.js";
import { transcriptFromWarmTurns } from "../src/warmHistory.js";
import { agentThreadNetwork, replicaHarnessAvailable } from "./support/agentThreadReplica.js";

const thread = mainThreadId(DEFAULT_AGENT_ID);
const closers: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of closers.splice(0)) await close(); });

function prompt(text: string, nodeId: string) {
  return agentPromptSubmission({
    conversationId: thread, text, parents: [], nodeId, runId: `run-${nodeId}`, authorDeviceId: "web",
    enrolledHostDeviceId: "desk", enrolledHostEpoch: "epoch-1", nowMs: 1_764_000_000_000,
  });
}

/** A real computer and a browser that has an enrollment with it but no replica. */
async function browserAndComputer() {
  const network = await agentThreadNetwork(["desk", "web"]);
  closers.push(() => network.close());
  await network.connect("desk", "web");
  const desk = network.device("desk");
  const web = network.device("web");
  const changed: string[] = [];
  let connected = true;
  const turns = await ControllerTurns.open({
    identity: web.identity, accountId: "account-uid",
    host: { deviceId: "desk", pairingEpoch: "current", signingPublicKey: desk.identity.publicKey },
    connected: () => connected,
    send: async envelope => { await desk.replication.receive(envelope); void network.flush(); },
    threadChanged: id => changed.push(id),
  });
  // The network delivers what the computer sends to the browser, not to a replica.
  web.replication = { receive: async envelope => { await turns.receive(envelope); return true; } } as typeof web.replication;
  const texts = async () => transcriptMessages((await desk.store.transcript(thread) as ReplicatedTranscript).items).map(item => item.text);
  return { desk, turns, changed, texts, disconnect: () => { connected = false; } };
}

describe.skipIf(!replicaHarnessAvailable)("prompts from a browser without a replica", () => {
  it("puts each prompt in the computer's log, after what is already there", async () => {
    const { desk, turns, changed, texts } = await browserAndComputer();
    await turns.submit(prompt("First", "node-1"));
    await turns.submit(prompt("Second", "node-2"));
    expect(await texts()).toEqual(["First", "Second"]);
    expect((await desk.store.transcript(thread))!.items.every(item => item.kind === "message")).toBe(true);
    // The commit itself told the browser to refresh what it shows.
    expect(changed).toContain(thread);
  });

  it("refuses at once when the computer is not connected", async () => {
    const { turns, disconnect } = await browserAndComputer();
    disconnect();
    await expect(turns.submit(prompt("Lost", "node-1"))).rejects.toThrow("Connect to your computer");
  });

  it("names the same workspace as the native store", async () => {
    const { desk } = await browserAndComputer();
    expect(await accountWorkspaceId("account-uid")).toBe(desk.store.accountWorkspaceId);
  });
});

it("shows a prompt this browser sent as working until its reply is logged", () => {
  const turn = { messageId: "node-1", nodeId: "node-1", role: "user" as const, text: "Hi", status: "final" as const,
    createdAt: "2026-12-30T00:00:00.000Z", displayOrdinal: 1, runId: "run-1", authorDeviceId: "web",
    authorDeviceName: null, executorDeviceId: "desk", executorDeviceName: null };
  const state = (open: ReadonlySet<string>) =>
    transcriptMessages(transcriptFromWarmTurns(thread, [turn], open).items)[0]!.runState;
  expect(state(new Set(["run-1"]))).toBe("running");
  expect(state(new Set())).toBeNull();
});
