/**
 * A phone's prompt to an agent's main thread, on real replicas.
 *
 * The phone opens an agent, which selects `thread:<agentId>`. Its prompt is built by
 * the same `agentPromptSubmission` the phone uses and sent through the real
 * `HistoryReplication`. The turn must be written to that thread and name the
 * agent's preferred computer as executor. Moving the agent changes the executor of
 * the next prompt.
 */
import { afterEach, describe, expect, it } from "vitest";
import type { ProfileTemplate } from "@assistant/core/conversation";
import { agentPromptSubmission } from "../src/agentPrompt.js";
import { agentThreadNetwork, replicaHarnessAvailable } from "./support/agentThreadReplica.js";

const networks: Array<{ close(): Promise<void> }> = [];
afterEach(async () => {
  await Promise.all(networks.splice(0).map(network => network.close()));
});

const HOST_EPOCH = "desk-a-epoch";

/** The phone's send, step for step as `browserMeshChat.sendConversationPrompt` does it for a replicated agent. */
async function sendAgentPrompt(net: Awaited<ReturnType<typeof agentThreadNetwork>>, agentId: string, text: string) {
  const phone = net.device("phone");
  const agent = (await phone.store.profileTemplates())
    .flatMap(row => row.kind === "profile_template_put" && row.template.templateId === agentId ? [row.template] : [])[0];
  const admission = await phone.replication.submitTurn(agentPromptSubmission({
    conversationId: agentId, text, parents: await phone.store.spineHeads(agentId),
    nodeId: globalThis.crypto.randomUUID(), runId: globalThis.crypto.randomUUID(),
    authorDeviceId: phone.identity.deviceId, enrolledHostDeviceId: "desk-a", enrolledHostEpoch: HOST_EPOCH,
    agent: agent as ProfileTemplate | undefined, nowMs: Date.now(),
  }));
  await net.flush();
  return admission;
}

/** The executor the replicated transcript records for one prompt, read back from the phone's replica. */
async function executorOf(net: Awaited<ReturnType<typeof agentThreadNetwork>>, agentId: string, text: string): Promise<string | undefined> {
  const transcript = await net.device("phone").store.transcript(agentId);
  const item = transcript?.items.find(entry => entry.kind === "message" && entry.message.text === text);
  return item?.kind === "message" ? item.message.executorDeviceId ?? undefined : undefined;
}

describe.skipIf(!replicaHarnessAvailable)("a phone's prompt to an agent's main thread (real replicas)", () => {
  it("writes the prompt to the agent's thread, on the agent's preferred computer", async () => {
    const net = await agentThreadNetwork(["desk-a", "desk-b", "phone"]);
    networks.push(net);
    await net.connect("desk-a", "desk-b");
    await net.connect("desk-a", "phone");
    await net.connect("desk-b", "phone");
    const phone = net.device("phone");
    const agent: ProfileTemplate = {
      templateId: "research-agent", displayName: "Research agent", description: "", instructions: "",
      protected: false, spawnDeviceIds: [], modelConfigId: "default", startingTemplate: null,
    };
    await phone.store.putProfileTemplate(agent);
    await net.commitAll();

    // The agent has no preferred computer yet: its turns run on this phone's enrolled host.
    expect(await sendAgentPrompt(net, "research-agent", "before the move")).toBe("sequenced");
    expect(await executorOf(net, "research-agent", "before the move")).toBe("desk-a");

    // Moving the agent to desk-b changes the executor of its next turn.
    await phone.store.putProfileTemplate({ ...agent, spawnDeviceIds: ["desk-b"], modelConfigId: "default" });
    await net.commitAll();
    expect(await sendAgentPrompt(net, "research-agent", "after the move")).toBe("sequenced");
    expect(await executorOf(net, "research-agent", "after the move")).toBe("desk-b");

    // Both turns live on the agent's own thread, which the phone reads by id.
    const transcript = await phone.store.transcript("research-agent");
    expect(transcript?.items.filter(item => item.kind === "message").map(item => item.kind === "message" ? item.message.text : "")).toEqual(
      expect.arrayContaining(["before the move", "after the move"]),
    );
    expect(await phone.store.spineHeads("research-agent")).not.toEqual([]);
  }, 120_000);
});

describe("mobile/web agentPromptSubmission model-config routing", () => {
  const conversation: ProfileTemplate = {
    templateId: "assistant-companion", displayName: "Conversation", description: "", instructions: "",
    protected: true, spawnDeviceIds: [], modelConfigId: "workstation-ollama", startingTemplate: null,
  };

  it("skips an offline first assignment for the next permitted online executor", () => {
    const submission = agentPromptSubmission({
      conversationId: conversation.templateId, text: "hello", parents: [], nodeId: "n", runId: "r",
      authorDeviceId: "phone", enrolledHostDeviceId: "macbook", enrolledHostEpoch: "epoch",
      agent: { ...conversation, spawnDeviceIds: ["offline", "macbook"] },
      connectedDeviceIds: new Set(["macbook"]), nowMs: 1000,
    });
    expect(submission.executorDeviceId).toBe("macbook");
    expect(submission.turn.expectedExecutorEpoch).toBe("epoch");
  });

  it("routes unassigned Conversation turns to the first connected desktop in its model config with null executor epoch", () => {
    const submission = agentPromptSubmission({
      conversationId: "assistant-companion",
      text: "Run on Windows GPU",
      parents: ["genesis:assistant-companion"],
      nodeId: "node-1",
      runId: "run-1",
      authorDeviceId: "phone-1",
      enrolledHostDeviceId: "macbook",
      enrolledHostEpoch: "macbook-epoch",
      agent: conversation,
      modelConfig: {
        configId: "workstation-ollama",
        name: "WINDOWS-HOST Qwen",
        entries: [
          { kind: "local", deviceId: "workstation", engine: "ollama", model: "qwen3.5:4b" },
          { kind: "local", deviceId: "macbook", engine: "ollama", model: "gemma4:latest" },
        ],
      },
      connectedDeviceIds: new Set(["macbook", "workstation"]),
      nowMs: 1_000,
    });
    expect(submission.executorDeviceId).toBe("workstation");
    expect(submission.turn.expectedExecutorEpoch).toBeNull();
  });

  it("falls back to the enrolled host with its epoch when the preferred local model host is offline", () => {
    const submission = agentPromptSubmission({
      conversationId: "assistant-companion",
      text: "Fallback to MacBook",
      parents: ["genesis:assistant-companion"],
      nodeId: "node-2",
      runId: "run-2",
      authorDeviceId: "web-1",
      enrolledHostDeviceId: "macbook",
      enrolledHostEpoch: "macbook-epoch",
      agent: conversation,
      modelConfig: {
        configId: "workstation-ollama",
        name: "WINDOWS-HOST Qwen",
        entries: [
          { kind: "local", deviceId: "workstation", engine: "ollama", model: "qwen3.5:4b" },
          { kind: "local", deviceId: "macbook", engine: "ollama", model: "gemma4:latest" },
        ],
      },
      connectedDeviceIds: new Set(["macbook"]),
      nowMs: 2_000,
    });
    expect(submission.executorDeviceId).toBe("macbook");
    expect(submission.turn.expectedExecutorEpoch).toBe("macbook-epoch");
  });
});
