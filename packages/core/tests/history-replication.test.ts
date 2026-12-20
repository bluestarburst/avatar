import { describe, expect, it } from "vitest";
import {
  HistoryReplication, canonicalJson, conversationWorkspaceValueDigest, createDeviceSigningIdentity,
  type ConversationWorkspaceEnvelope, type ReplicaHead, type ReplicaIngestResult, type ReplicationStore,
} from "../src/conversation.js";
import { readLogWorkspace } from "../src/conversation/replicated/logWorkspace.js";
import { SequencedTurnDelivery, verifyTurnProposal, type SequencedTurnIntent, type SequencedTurnProposal } from "../src/conversation/replicated/replicatedTurn.js";
import type { ReplicaEntriesRequestPayload, ReplicaLogEntry } from "../src/conversation/replicatedHistoryContract.js";

const streamId = "thread:chat";
const accountWorkspaceId = "account-workspace";
const genesis = "genesis:chat";
const root = "root";

async function digest(entry: ReplicaLogEntry): Promise<string> {
  const { signature: _signature, ...unsigned } = entry;
  return conversationWorkspaceValueDigest(unsigned);
}

class MemoryReplica implements ReplicationStore {
  readonly accountWorkspaceId = accountWorkspaceId;
  private readonly logs = new Map<string, ReplicaLogEntry[]>();
  commits = 0;

  async readFrontier(): Promise<ReplicaHead[]> {
    return Promise.all([...this.logs.values()].map(async entries => {
      const last = entries[entries.length - 1]!;
      return { streamId: last.streamId, originDeviceId: last.originDeviceId, headSeq: last.originSeq, headDigest: await digest(last) };
    }));
  }

  async exportMissing(_peer: string, request: Omit<ReplicaEntriesRequestPayload, "kind" | "requestId">) {
    const log = this.logs.get(request.originDeviceId) ?? [];
    const entries: ReplicaLogEntry[] = [];
    for (const entry of log.slice(Number(request.fromSeq) - 1, Number(request.fromSeq) - 1 + request.maxEntries)) {
      if (entries.length && new TextEncoder().encode(canonicalJson([...entries, entry])).byteLength > request.maxBytes) break;
      entries.push(entry);
    }
    return { entries, complete: Number(request.fromSeq) - 1 + entries.length >= log.length };
  }

  async ingestBatch(_peer: string, entries: readonly ReplicaLogEntry[]): Promise<ReplicaIngestResult> {
    const origin = entries[0]!.originDeviceId;
    const log = [...this.logs.get(origin) ?? []];
    let added = 0;
    for (const entry of entries) {
      const seq = Number(entry.originSeq);
      const previous = log.at(-1);
      const existing = log[seq - 1];
      if (existing && await digest(existing) === await digest(entry)) continue;
      if (seq !== log.length + 1 || entry.prevDigest !== (previous ? await digest(previous) : null)) {
        return { outcome: "rejected", rejection: "chain_mismatch", head: (await this.readFrontier()).find(head => head.originDeviceId === origin) ?? null };
      }
      log.push(entry);
      added += 1;
    }
    this.logs.set(origin, log);
    this.commits += added;
    return { outcome: "applied", head: (await this.readFrontier()).find(head => head.originDeviceId === origin)! };
  }

  async write(origin: string, nodeId: string, parents: string[], text = nodeId): Promise<void> {
    const last = this.logs.get(origin)?.at(-1);
    const originSeq = String(Number(last?.originSeq ?? "0") + 1);
    const hlc = { wallMs: Number(originSeq), counter: 0, deviceId: origin };
    // The thread has no creation entry: `genesis` is only the virtual parent of the first turn.
    const event: ReplicaLogEntry["event"] = {
      kind: "turn", conversationId: "chat", nodeId, parents, authoredHlc: hlc, authorDeviceId: origin,
      executorDeviceId: null, expectedExecutorEpoch: null, runId: null, text, role: "system", admission: "offline",
    };
    const result = await this.ingestBatch(origin, [{
      contract: "assistant.replica-entry/1", accountWorkspaceId, streamId, originDeviceId: origin,
      originSeq, prevDigest: last ? await digest(last) : null, hlc, event, signature: "fixtureSignature".repeat(4),
    }]);
    if (result.outcome !== "applied") throw new Error("Invalid test fixture");
  }

  nodes() {
    return [...this.logs.values()].flat().map(entry => entry.event)
      .flatMap(event => event.kind === "turn" ? [event] : []);
  }

  // Reference projection for the specific shape used by the harness: one
  // shared turn, two one-turn branches and one optional joining turn.
  async forkProjectionDigest() {
    const turns = this.nodes().filter(event => event.kind === "turn");
    const common = turns.find(turn => turn.parents.includes(genesis));
    const branches = turns.filter(turn => turn.parents.length === 1 && turn.parents[0] === common?.nodeId)
      .sort((left, right) => left.authoredHlc.wallMs - right.authoredHlc.wallMs
        || left.authorDeviceId.localeCompare(right.authorDeviceId));
    const joint = turns.find(turn => turn.parents.length > 1
      && branches.every(branch => turn.parents.includes(branch.nodeId)));
    const message = (id: string) => ["m", id, "final", null];
    const items = [message(common!.nodeId), ["d", common!.nodeId, joint?.nodeId ?? null, false,
      branches.map(branch => [branch.nodeId, [message(branch.nodeId)]])]];
    if (joint) items.push(message(joint.nodeId));
    return conversationWorkspaceValueDigest({ c: "chat", w: accountWorkspaceId, i: items });
  }
}

async function network() {
  const names = ["A", "B", "C"];
  const identities = new Map(await Promise.all(names.map(async name => [name, await createDeviceSigningIdentity(name)] as const)));
  const stores = new Map(names.map(name => [name, new MemoryReplica()]));
  const peers = new Map<string, HistoryReplication>();
  const routes = new Set<string>();
  const envelopes: ConversationWorkspaceEnvelope[] = [];
  const history: ConversationWorkspaceEnvelope[] = [];
  const route = (left: string, right: string) => [left, right].sort().join("");
  for (const identity of identities.values()) {
    const name = identity.deviceId;
    peers.set(name, new HistoryReplication({
      identity, store: stores.get(name)!,
      settledPeer: deviceId => routes.has(route(name, deviceId))
        ? { deviceId, pairingEpoch: "current", signingPublicKey: identities.get(deviceId)!.publicKey } : undefined,
      settledDeviceIds: () => names.filter(other => routes.has(route(name, other))),
      send: async envelope => {
        if (!routes.has(route(name, envelope.targetDeviceId))) throw new Error("Partitioned");
        envelopes.push(envelope);
        history.push(envelope);
      },
    }));
  }

  async function flush(intercept?: (envelope: ConversationWorkspaceEnvelope) => boolean) {
    let remaining = 350;
    while (envelopes.length) {
      if (--remaining === 0) throw new Error("Replication did not settle");
      const envelope = envelopes.shift()!;
      if (routes.has(route(envelope.senderDeviceId, envelope.targetDeviceId)) && !intercept?.(envelope)) {
        await peers.get(envelope.targetDeviceId)!.receive(envelope);
      }
    }
  }

  return {
    stores, history, flush,
    async connect(left: string, right: string) {
      routes.add(route(left, right));
      await peers.get(left)!.peerReady(right);
    },
    disconnect(left: string, right: string) { routes.delete(route(left, right)); },
    async write(device: string, nodeId: string, parents: string[], text?: string) {
      await stores.get(device)!.write(device, nodeId, parents, text);
      await peers.get(device)!.localCommitted();
    },
  };
}

describe("account history replication", () => {
  it("relays both partitioned branches and their rejoin through a third device", async () => {
    const mesh = await network();
    await mesh.write("A", root, [genesis]);
    await mesh.connect("A", "B");
    await mesh.connect("B", "C");
    await mesh.flush();

    mesh.disconnect("A", "B");
    await mesh.write("A", "left", [root]);
    await mesh.write("C", "right", [root]);
    await mesh.flush();
    expect(mesh.stores.get("A")!.nodes().map(node => node.nodeId)).not.toContain("right");

    await mesh.connect("A", "B");
    await mesh.flush();
    for (const store of mesh.stores.values()) {
      expect(store.nodes().map(node => node.nodeId).sort()).toEqual(["left", "right", root].sort());
    }
    expect(mesh.history.some(frame => frame.senderDeviceId === "B" && frame.targetDeviceId === "A"
      && frame.payload.kind === "replica_entries_page" && frame.payload.entries.some(entry => entry.originDeviceId === "C"))).toBe(true);

    await mesh.write("B", "join", ["left", "right"]);
    await mesh.flush();
    const message = (id: string) => ["m", id, "final", null];
    const expected = await conversationWorkspaceValueDigest({
      c: "chat", w: accountWorkspaceId, i: [
        message(root), ["d", root, "join", false, [["right", [message("right")]], ["left", [message("left")]]]], message("join"),
      ],
    });
    for (const store of mesh.stores.values()) expect(await store.forkProjectionDigest()).toBe(expected);
  });

  it("replicates an oversized entry in a singleton page and continues to the next entry", async () => {
    const mesh = await network();
    const text = "x".repeat(256 * 1024);
    await mesh.write("A", root, [genesis], text);
    await mesh.write("A", "next", [root]);
    await mesh.connect("B", "A");
    await mesh.flush();

    const pages = mesh.history.flatMap(frame =>
      frame.senderDeviceId === "A" && frame.targetDeviceId === "B" && frame.payload.kind === "replica_entries_page"
        ? [frame.payload] : []);
    expect(pages.map(page => page.entries.map(entry => entry.originSeq))).toEqual([["1"], ["2"]]);
    expect(mesh.stores.get("B")!.nodes()).toContainEqual(expect.objectContaining({ nodeId: root, text }));
    expect(await mesh.stores.get("B")!.readFrontier()).toEqual(await mesh.stores.get("A")!.readFrontier());
  });

  it("resumes from the durable prefix when a later page is lost", async () => {
    const mesh = await network();
    const text = "x".repeat(120_000);
    for (let index = 1; index <= 5; index++) {
      await mesh.write("A", String(index), [index === 1 ? genesis : String(index - 1)], text);
    }
    await mesh.connect("B", "A");
    let pages = 0;
    await mesh.flush(envelope => {
      if (envelope.payload.kind !== "replica_entries_page" || ++pages !== 2) return false;
      mesh.disconnect("A", "B");
      return true;
    });
    const recipient = mesh.stores.get("B")!;
    const [prefix] = await recipient.readFrontier();
    expect(prefix?.headSeq).toBe("2");
    expect(recipient.commits).toBe(2);

    const resumeIndex = mesh.history.length;
    await mesh.connect("B", "A");
    await mesh.flush();
    expect(mesh.history.slice(resumeIndex).find(frame => frame.payload.kind === "replica_entries_request")?.payload)
      .toMatchObject({ fromSeq: "3" });
    expect(recipient.nodes().map(node => node.nodeId)).toEqual(["1", "2", "3", "4", "5"]);
    expect(recipient.commits).toBe(5);
    expect(await recipient.readFrontier()).toEqual(await mesh.stores.get("A")!.readFrontier());
  });
});

describe("durable sequenced turns", () => {
  it("waits for stale parents and re-signs the same turn before retiring it on acceptance", async () => {
    const identity = await createDeviceSigningIdentity("author");
    let saved: SequencedTurnIntent | undefined;
    let caughtUp = false;
    const sent: SequencedTurnProposal[] = [];
    const delivery = new SequencedTurnDelivery(identity, {
      read: async () => saved,
      replace: async (previous, next) => {
        if (saved !== previous) return false;
        saved = next;
        return true;
      },
      accept: async previous => { if (saved === previous) saved = undefined; },
      hasSpineNodes: async (_conversationId, ids) => caughtUp && ids.includes("new-head"),
    }, async (_peer, proposal) => { sent.push(proposal); });
    await delivery.propose({
      kind: "turn", admission: "sequenced", role: "user", nodeId: "turn", runId: "run",
      conversationId: "chat", executorDeviceId: "host", expectedExecutorEpoch: "epoch", authorDeviceId: "author",
      authoredHlc: { wallMs: 100, counter: 0, deviceId: "author" }, parents: ["old-head"], text: "Question",
    });
    await delivery.receive("host", { kind: "turn_stale_heads", turnId: "turn", currentHeads: ["new-head"] });
    expect(sent).toHaveLength(1);
    expect(saved).toBeDefined();
    caughtUp = true;
    await delivery.resume("turn");
    expect(sent[1]).toMatchObject({
      turnId: "turn", expectedHeads: ["new-head"], turn: { nodeId: "turn", runId: "run", text: "Question", parents: ["new-head"] },
    });
    expect(await verifyTurnProposal(sent[1]!, "author", identity.publicKey)).toBe(true);
    expect(sent[1]!.turn.authorSignature).not.toBe(sent[0]!.turn.authorSignature);
    const accepted = {
      kind: "turn_accepted" as const, turnId: "turn",
      entry: { streamId, originSeq: "1", originDeviceId: "host", digest: "a".repeat(64) },
    };
    await delivery.receive("other", accepted);
    expect(saved).toBeDefined();
    await delivery.receive("host", accepted);
    expect(saved).toBeUndefined();
  });
});

it("lists each profile's thread before its first turn, named after the profile", async () => {
  const threads = await readLogWorkspace({
    projections: async () => [],
    transcript: async () => null,
    profileTemplates: async () => [{ kind: "profile_template_put", template: { templateId: "research", displayName: "Research",
      description: "", instructions: "", protected: false, spawnDeviceIds: [], modelConfigId: "default", startingTemplate: null } }],
  }, { hostDeviceId: "desk", hostEpoch: "epoch" });
  expect(threads.map(thread => [thread.conversation.conversationId, thread.conversation.title]))
    .toEqual([["assistant-companion", "Assistant"], ["research", "Research"]]);
});

it("shows a device the proof of its own fork, and the device then advertises its new log", async () => {
  const idA = await createDeviceSigningIdentity("A");
  const idB = await createDeviceSigningIdentity("B");
  const entryAt1 = (nodeId: string): ReplicaLogEntry => ({
    contract: "assistant.replica-entry/1", accountWorkspaceId, streamId, originDeviceId: "A",
    originSeq: "1", prevDigest: null, hlc: { wallMs: 1, counter: 0, deviceId: "A" },
    event: {
      kind: "turn", conversationId: "chat", nodeId, parents: [genesis],
      authoredHlc: { wallMs: 1, counter: 0, deviceId: "A" }, authorDeviceId: "A",
      executorDeviceId: null, expectedExecutorEpoch: null, runId: null, text: nodeId, role: "user", admission: "offline",
    },
    signature: "fixtureSignature".repeat(4),
  });
  const localEntry = entryAt1("local-a");
  const peerEntry = entryAt1("old-a");
  const forkDigest = "f".repeat(64);

  let aForked = false;
  const storeA: ReplicationStore = {
    accountWorkspaceId,
    readFrontier: async () => aForked
      ? [{ streamId: "account", originDeviceId: "A~0123456789ab", headSeq: "1", headDigest: "e".repeat(64) }]
      : [{ streamId, originDeviceId: "A", headSeq: "1", headDigest: await digest(localEntry) }],
    exportMissing: async (_peer, range) => ({ entries: range.streamId === streamId ? [localEntry] : [], complete: true }),
    hasOwnEntry: async (_s, seq, d) => seq === "1" && d === await digest(localEntry),
    forkedOriginStreams: async () => aForked ? [{ streamId, originDeviceId: "A", headSeq: "1", headDigest: forkDigest }] : [],
    ingestBatch: async (_peer, entries) => {
      if (entries.length === 2 && entries.every(e => e.originSeq === "1")) {
        aForked = true;
        return { outcome: "rejected", rejection: "equivocation", head: null, writerRenewed: true };
      }
      return { outcome: "applied", head: null };
    },
  };
  const storeB: ReplicationStore = {
    accountWorkspaceId,
    readFrontier: async () => [],
    forkedOriginStreams: async origin => origin === "A"
      ? [{ streamId, originDeviceId: "A", headSeq: "1", headDigest: forkDigest }]
      : [],
    exportMissing: async (_peer, range) => range.originDeviceId === "A" && range.fromSeq === "1"
      ? { entries: [peerEntry, localEntry], complete: true }
      : { entries: [], complete: true },
    ingestBatch: async () => ({ outcome: "rejected", rejection: "equivocation", head: null }),
  };

  const queue: ConversationWorkspaceEnvelope[] = [];
  const peerA = new HistoryReplication({
    identity: idA, store: storeA,
    settledPeer: d => d === "B" ? { deviceId: "B", pairingEpoch: "current", signingPublicKey: idB.publicKey } : undefined,
    settledDeviceIds: () => ["B"],
    send: async env => { queue.push(env); },
  });
  const peerB = new HistoryReplication({
    identity: idB, store: storeB,
    settledPeer: d => d === "A" ? { deviceId: "A", pairingEpoch: "current", signingPublicKey: idA.publicKey } : undefined,
    settledDeviceIds: () => ["A"],
    send: async env => { queue.push(env); },
  });

  const advertised: string[] = [];
  await peerA.peerReady("B");
  await peerB.peerReady("A");
  while (queue.length) {
    const env = queue.shift()!;
    if (env.targetDeviceId === "A") await peerA.receive(env);
    else {
      if (env.payload.kind === "replica_heads") advertised.push(...env.payload.streams.map(stream => stream.originDeviceId));
      await peerB.receive(env);
    }
  }
  expect(aForked).toBe(true);
  expect(advertised).toContain("A~0123456789ab");
});
