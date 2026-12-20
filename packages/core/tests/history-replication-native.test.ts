/**
 * Multi-device replication over the real native store.
 *
 * Three in-process devices (a desktop host and two clients) each run the
 * production `HistoryReplication` over `NativeReplicationStore`, whose
 * requests go to `replica_store::execute` in the Rust crate (the function the
 * Tauri commands call) with a temporary SQLite database per device. Only the
 * OpenRTC route layer is simulated, as settled-route observations.
 *
 * Build the bridge first (`pnpm --filter @assistant/core test:native-replication`
 * does both):
 *   cargo +1.92 build --manifest-path crates/conversation-store/Cargo.toml \
 *     --example replica_harness --features replica-harness
 * or point ASSISTANT_REPLICA_HARNESS at a built binary.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { afterEach, describe, expect, it } from "vitest";
import {
  HistoryReplication, NativeReplicationStore, createDeviceSigningIdentity, nativeReplicatedTurns,
  type ConversationWorkspaceEnvelope, type DeviceSigningIdentity, type NativeReplicaRequest,
} from "../src/conversation.js";
import { recordTaskBrief, recordTaskReport, recordTaskStarted } from "../src/conversation/replicated/taskProjection.js";
import { readLogWorkspace } from "../src/conversation/replicated/logWorkspace.js";
import type { ReplicatedTranscript, TurnEvent } from "../src/conversation/replicatedHistoryContract.js";

const harnessName = process.platform === "win32" ? "replica_harness.exe" : "replica_harness";
const harnessPath = process.env.ASSISTANT_REPLICA_HARNESS
  ?? fileURLToPath(new URL(`../../../crates/conversation-store/target/debug/examples/${harnessName}`, import.meta.url));
const available = existsSync(harnessPath);

class Harness {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  private next = 0;
  nowMs = 1_764_000_000_000;

  constructor() {
    this.child = spawn(harnessPath, [], { stdio: ["pipe", "pipe", "pipe"] });
    createInterface({ input: this.child.stdout }).on("line", line => {
      const response = JSON.parse(line) as { id: number; ok: boolean; value?: unknown; error?: string };
      const waiter = this.pending.get(response.id);
      this.pending.delete(response.id);
      if (response.ok) waiter?.resolve(response.value ?? null);
      else waiter?.reject(new Error(response.error));
    });
  }

  call(message: Record<string, unknown>): Promise<unknown> {
    const id = ++this.next;
    return new Promise((resolvePromise, reject) => {
      this.pending.set(id, { resolve: resolvePromise, reject });
      this.child.stdin.write(JSON.stringify({ ...message, id }) + "\n");
    });
  }

  invoke(device: string) {
    return (request: NativeReplicaRequest) => this.call({ op: "execute", device, request, nowMs: (this.nowMs += 1) });
  }

  /** Resolves once the process has exited; Windows keeps its SQLite files locked until then. */
  close(): Promise<void> {
    if (this.child.exitCode !== null || this.child.signalCode !== null) return Promise.resolve();
    const exited = new Promise<void>(done => this.child.once("exit", () => done()));
    this.child.kill();
    return exited;
  }
}

interface Node {
  identity: DeviceSigningIdentity;
  store: NativeReplicationStore;
  replication: HistoryReplication;
}

const harnesses: Harness[] = [];
const directories: string[] = [];
afterEach(async () => {
  await Promise.all(harnesses.splice(0).map(harness => harness.close()));
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

/** `desktopNames` are further computers signed in to the same account as the first. */
async function mesh(clientNames: string[], desktopNames: string[] = []) {
  const harness = new Harness();
  harnesses.push(harness);
  const directory = mkdtempSync(join(tmpdir(), "assistant-replica-"));
  directories.push(directory);
  const names = ["host", ...clientNames, ...desktopNames];
  const identities = new Map(await Promise.all(names.map(async name => [name, await createDeviceSigningIdentity(name)] as const)));
  const host = identities.get("host")!;

  // The shipping host database: its paired clients, then two settled exchanges it answered itself.
  await harness.call({ op: "open", device: "host", host: true, path: join(directory, "host.sqlite3"), identity: host });
  await harness.call({
    op: "seed_host", device: "host",
    peers: clientNames.map(name => ({ deviceId: name, publicKey: identities.get(name)!.publicKey })),
  });
  for (const name of clientNames) {
    await harness.call({
      op: "open", device: name, host: false, path: join(directory, `${name}.sqlite3`), identity: identities.get(name),
      enrolledHost: { hostDeviceId: "host", hostSigningPublicKey: host.publicKey },
    });
  }

  // Each further desktop and the first exchanged keys over the protected channel.
  for (const name of desktopNames) {
    await harness.call({ op: "open", device: name, host: true, path: join(directory, `${name}.sqlite3`), identity: identities.get(name) });
    await harness.call({ op: "seed_host", device: name, peers: [{ deviceId: "host", publicKey: host.publicKey }] });
    await harness.call({ op: "pair_device", device: "host", peer: { deviceId: name, publicKey: identities.get(name)!.publicKey } });
  }

  const routes = new Set<string>();
  const route = (left: string, right: string) => [left, right].sort().join("|");
  const queue: ConversationWorkspaceEnvelope[] = [];
  const errors: string[] = [];
  const accepted: TurnEvent[] = [];
  const nodes = new Map<string, Node>();
  async function addNode(name: string) {
    const identity = identities.get(name)!;
    const store = await NativeReplicationStore.open(harness.invoke(name), "account-uid", name);
    const replication = new HistoryReplication({
      identity, store,
      // The OpenRTC observer: a peer is settled only while its route is.
      settledPeer: deviceId => routes.has(route(name, deviceId))
        ? { deviceId, pairingEpoch: "current", signingPublicKey: identities.get(deviceId)!.publicKey } : undefined,
      settledDeviceIds: () => names.filter(other => other !== name && routes.has(route(name, other))),
      send: async envelope => {
        if (!routes.has(route(name, envelope.targetDeviceId))) throw new Error("Partitioned");
        queue.push(envelope);
      },
      turns: nativeReplicatedTurns(store, { onAccepted: async turn => { accepted.push(turn); } }),
      onRejection: code => errors.push(`${name}:${code}`),
    });
    nodes.set(name, { identity, store, replication });
  }
  for (const name of names) await addNode(name);
  const hostStore = nodes.get("host")!.store;
  for (const index of [0, 1]) {
    const nodeId = `trip-u${index}`;
    const wallMs = (harness.nowMs += 10);
    const written = await hostStore.author("thread:trip", {
      kind: "turn", conversationId: "trip", nodeId, parents: await hostStore.spineHeads("trip"), authorDeviceId: "host", role: "user",
      authoredHlc: { wallMs, counter: 0, deviceId: "host" }, executorDeviceId: "host", runId: `trip-r${index}`,
      expectedExecutorEpoch: null, text: `Question ${index}`, admission: "offline",
    });
    expect(written.outcome).not.toBe("rejected");
    await hostStore.author("thread:trip", {
      kind: "reply_revision", conversationId: "trip", runId: `trip-r${index}`, replyTo: nodeId, messageId: `trip-a${index}`,
      executorDeviceId: "host", executorEpoch: "host-epoch", revision: "2", status: "final", text: `Answer ${index}`,
      parts: [{ kind: "text", partId: "p0", status: "final", text: `Answer ${index}` }], finishReason: "stop",
    });
    await hostStore.author("thread:trip", {
      kind: "run_state", conversationId: "trip", runId: `trip-r${index}`, turnNodeId: nodeId, executorDeviceId: "host",
      executorEpoch: "host-epoch", revision: "2", state: "complete", errorCode: null,
    });
  }

  async function flush() {
    for (let remaining = 5_000; queue.length; remaining -= 1) {
      if (remaining === 0) throw new Error("Replication did not settle");
      const envelope = queue.shift()!;
      if (!routes.has(route(envelope.senderDeviceId, envelope.targetDeviceId))) continue;
      try {
        await nodes.get(envelope.targetDeviceId)!.replication.receive(envelope);
      } catch (error) {
        errors.push(`${envelope.targetDeviceId}:${(error as Error).message}`);
      }
    }
  }

  return {
    nodes, errors, accepted, harness, routes,
    async connect(left: string, right: string) {
      routes.add(route(left, right));
      // Both ends observe the settled route; nothing else starts replication.
      await nodes.get(left)!.replication.peerReady(right);
      await nodes.get(right)!.replication.peerReady(left);
      await flush();
    },
    disconnect(left: string, right: string) { routes.delete(route(left, right)); },
    route,
    flush,
    async prompt(name: string, nodeId: string, thread = "trip"): Promise<"sequenced" | "offline"> {
      const node = nodes.get(name)!;
      const parents = await node.store.spineHeads(thread);
      const result = await node.replication.submitTurn({
        executorDeviceId: "host",
        turn: {
          kind: "turn", conversationId: thread, nodeId, parents, authorDeviceId: name, role: "user",
          authoredHlc: { wallMs: (harness.nowMs += 1), counter: 0, deviceId: name },
          runId: `run-${nodeId}`, expectedExecutorEpoch: "host-epoch", text: `Prompt ${nodeId} from ${name}`, admission: "sequenced",
        },
      });
      await flush();
      return result;
    },
    async digests() {
      const values = new Map<string, string>();
      for (const [name, node] of nodes) {
        const projection = (await node.store.projections()).find(summary => summary.conversationId === "trip");
        values.set(name, projection?.projectionDigest ?? "missing");
      }
      return values;
    },
    async transcript(name: string, thread = "trip"): Promise<ReplicatedTranscript> {
      return (await nodes.get(name)!.store.transcript(thread))!;
    },
    async digest(name: string, thread: string) {
      return (await nodes.get(name)!.store.projections()).find(summary => summary.conversationId === thread)?.projectionDigest ?? "missing";
    },
    /** A client's database is lost and recreated under the same device identity. */
    async reset(name: string) {
      await harness.call({
        op: "open", device: name, host: false, path: join(directory, `${name}-reset.sqlite3`), identity: identities.get(name),
        enrolledHost: { hostDeviceId: "host", hostSigningPublicKey: host.publicKey },
      });
      await addNode(name);
    },
    /** The host's pairing repository enrolls a device that just signed in; the host then signs its roster. */
    async signIn(name: string) {
      const identity = await createDeviceSigningIdentity(name);
      identities.set(name, identity);
      names.push(name);
      await harness.call({ op: "pair_device", device: "host", peer: { deviceId: name, publicKey: identity.publicKey } });
      await nodes.get("host")!.store.syncRoster("Mac Studio");
      await harness.call({
        op: "open", device: name, host: false, path: join(directory, `${name}.sqlite3`), identity,
        enrolledHost: { hostDeviceId: "host", hostSigningPublicKey: host.publicKey },
      });
      await addNode(name);
    },
  };
}

function divergenceStates(transcript: ReplicatedTranscript) {
  return transcript.items.flatMap(item => item.kind === "divergence" ? [item.divergence.state] : []);
}

function unique<T>(values: Iterable<T>) { return [...new Set(values)]; }

describe.skipIf(!available)("history replication over the native store", () => {
  it("keeps a reset device the same device: it retires its forked log, keeps what it typed since, and settles", async () => {
    const net = await mesh(["phone", "laptop"]);
    const write = async (thread: string, nodeId: string) => {
      const store = net.nodes.get("phone")!.store;
      const written = await store.author(`thread:${thread}`, {
        kind: "turn", conversationId: thread, nodeId, parents: await store.spineHeads(thread), authorDeviceId: "phone", role: "user",
        authoredHlc: { wallMs: (net.harness.nowMs += 10), counter: 0, deviceId: "phone" }, executorDeviceId: "host",
        runId: `run-${nodeId}`, expectedExecutorEpoch: null, text: nodeId, admission: "offline",
      });
      expect(written.outcome).not.toBe("rejected");
    };
    await write("grown", "old-1");
    await write("grown", "old-2");
    await write("shrunk", "old-3");
    await write("shrunk", "old-4");
    await net.connect("host", "phone");
    await net.connect("host", "laptop");
    net.disconnect("host", "phone");

    await net.reset("phone");
    // Longer than the old chain, so the host asks past its own head and meets a chain mismatch.
    for (const nodeId of ["new-1", "new-2", "new-3"]) await write("grown", nodeId);
    // Shorter than the old chain, so only comparing the origin's own head finds it.
    await write("shrunk", "new-4");
    await net.connect("host", "phone");

    const forkedOn = async (name: string) => (await net.nodes.get(name)!.store.accountDevices())
      .filter(device => device.forked).map(device => device.deviceId);
    await net.connect("host", "laptop");
    for (const name of ["host", "phone", "laptop"]) {
      expect(await forkedOn(name)).toEqual([]);
      expect(net.nodes.get(name)!.store.authoringBlocked).toBe(false);
      // Still one phone, under the id it always had.
      expect((await net.nodes.get(name)!.store.accountDevices()).filter(device => !device.revoked).map(device => device.deviceId).sort())
        .toEqual(["host", "laptop", "phone"]);
    }
    for (const thread of ["grown", "shrunk"]) {
      expect(unique(await Promise.all(["host", "phone", "laptop"].map(name => net.digest(name, thread))))).toHaveLength(1);
    }
    const shown = JSON.stringify([await net.transcript("host", "grown"), await net.transcript("host", "shrunk")]);
    // Everything the device holds or was shown as proof is written again.
    for (const nodeId of ["old-1", "old-3", "new-1", "new-2", "new-3", "new-4"]) expect(shown).toContain(`"${nodeId}"`);

    // Hearing from it again changes nothing, and a third device does not start an echo.
    const known = net.errors.length;
    await net.connect("host", "phone");
    await net.connect("host", "laptop");
    expect(net.errors.slice(known)).toEqual([]);
  });

  it("partitions three devices, writes on both sides, reconnects and converges to one digest", async () => {
    const net = await mesh(["phone", "laptop"]);
    await net.connect("host", "phone");
    await net.connect("host", "laptop");
    await net.connect("phone", "laptop");
    const imported = await net.digests();
    expect(unique(imported.values())).toHaveLength(1);
    expect(imported.get("host")).not.toBe("missing");
    expect((await net.transcript("phone")).items.map(item => item.kind === "message" && item.message.text))
      .toEqual(["Question 0", "Answer 0", "Question 1", "Answer 1"]);

    // Online: a phone prompt is sequenced through the executor (D2).
    expect(await net.prompt("phone", "online")).toBe("sequenced");
    expect(net.accepted.map(turn => turn.nodeId)).toEqual(["online"]);
    expect(unique((await net.digests()).values())).toHaveLength(1);

    // Partition {host} | {phone, laptop}; both sides keep writing (D3).
    net.disconnect("host", "phone");
    net.disconnect("host", "laptop");
    await net.nodes.get("host")!.store.author("thread:trip", {
      kind: "turn", conversationId: "trip", nodeId: "on-host", parents: await net.nodes.get("host")!.store.spineHeads("trip"),
      authorDeviceId: "host", role: "user", authoredHlc: { wallMs: (net.harness.nowMs += 1), counter: 0, deviceId: "host" },
      executorDeviceId: "host", runId: "run-on-host", expectedExecutorEpoch: null, text: "Typed on the desktop", admission: "offline",
    });
    expect(await net.prompt("phone", "on-phone")).toBe("offline");
    await net.nodes.get("phone")!.replication.localCommitted();
    await net.flush();
    const split = await net.digests();
    expect(split.get("phone")).toBe(split.get("laptop"));
    expect(split.get("host")).not.toBe(split.get("phone"));

    // Reconnect: the host learns the phone's turn relayed by the laptop.
    await net.connect("host", "laptop");
    await net.connect("host", "phone");
    const converged = await net.digests();
    expect(unique(converged.values())).toHaveLength(1);
    for (const name of net.nodes.keys()) expect(divergenceStates(await net.transcript(name))).toEqual(["open"]);

    // W1: the next turn lists both heads and closes the divergence everywhere.
    expect(await net.prompt("laptop", "after")).toBe("sequenced");
    const rejoined = await net.digests();
    expect(unique(rejoined.values())).toHaveLength(1);
    for (const name of net.nodes.keys()) {
      const transcript = await net.transcript(name);
      expect(divergenceStates(transcript)).toEqual(["rejoined"]);
      expect(transcript.completeness).toBe("complete");
    }
    expect(net.errors).toEqual([]);
  }, 60_000);

  it("rejects a device outside the roster and an origin outside the stream at the bridge", async () => {
    const net = await mesh(["phone"]);
    await net.connect("host", "phone");
    const host = net.nodes.get("host")!.store;
    // An unenrolled device gets no heads and cannot deliver entries.
    await expect(host.readFrontier("stranger")).rejects.toThrow(/not authorized/u);
    const page = await host.exportMissing("phone", {
      streamId: "thread:trip", originDeviceId: "host", fromSeq: "1", maxEntries: 250, maxBytes: 262_144,
    });
    const fresh = await mesh(["phone"]);
    const phone = fresh.nodes.get("phone")!.store;
    expect((await phone.ingestBatch("stranger", page.entries)).rejection).toBe("not_member");
    // Entries signed by a host the phone did not enroll with fail its roster key.
    expect((await phone.ingestBatch("host", page.entries)).rejection).toBe("bad_signature");
    // Local entries cannot be smuggled in as a peer page.
    await expect(phone.ingestBatch(phone.localDeviceId, page.entries)).rejects.toThrow();
  }, 60_000);

  it("lets every device write the Assistant main thread while apart, shows one divergence, and joins it on the next turn", async () => {
    const net = await mesh(["phone", "laptop"]);
    for (const [left, right] of [["host", "phone"], ["host", "laptop"], ["phone", "laptop"]]) await net.connect(left, right);
    // The main thread was never created: the first turn is its first entry.
    expect(await net.nodes.get("phone")!.store.spineHeads("assistant")).toEqual(["genesis:assistant"]);
    net.disconnect("host", "phone");
    net.disconnect("host", "laptop");
    net.disconnect("phone", "laptop");
    // Fully partitioned, every device can still write to the Assistant, with no gate and no waiting.
    expect(await net.prompt("host", "a-host", "assistant")).toBe("offline");
    expect(await net.prompt("phone", "a-phone", "assistant")).toBe("offline");
    expect(await net.prompt("laptop", "a-laptop", "assistant")).toBe("offline");
    expect(new Set((await Promise.all(["host", "phone", "laptop"].map(name => net.digest(name, "assistant"))))).size).toBe(3);
    // Reconnect: one divergence everywhere, with every device's branch kept.
    await net.connect("host", "phone");
    await net.connect("phone", "laptop");
    await net.connect("host", "laptop");
    const digests = await Promise.all(["host", "phone", "laptop"].map(name => net.digest(name, "assistant")));
    expect(new Set(digests).size).toBe(1);
    for (const name of net.nodes.keys()) {
      const view = await net.transcript(name, "assistant");
      const divergences = view.items.flatMap(item => item.kind === "divergence" ? [item.divergence] : []);
      expect(divergences).toHaveLength(1);
      expect(divergences[0]!.state).toBe("open");
      expect(divergences[0]!.branches).toHaveLength(3);
      expect(divergences[0]!.notice.kind).toBe("history_diverged");
    }
    // The next turn from a device that has seen every head joins the branches.
    expect(await net.prompt("laptop", "a-after", "assistant")).toBe("sequenced");
    for (const name of net.nodes.keys()) {
      const view = await net.transcript(name, "assistant");
      expect(divergenceStates(view)).toEqual(["rejoined"]);
      expect(view.completeness).toBe("complete");
    }
    expect(net.errors).toEqual([]);
  }, 60_000);

  it("stops delivering to a revoked device while the rest of the account keeps receiving", async () => {
    const net = await mesh(["phone", "laptop"]);
    for (const [left, right] of [["host", "phone"], ["host", "laptop"], ["phone", "laptop"]]) await net.connect(left, right);
    expect(await net.prompt("phone", "before", "assistant")).toBe("sequenced");
    expect(await net.digest("laptop", "assistant")).toBe(await net.digest("host", "assistant"));
    const before = await net.digest("laptop", "assistant");
    // The host revokes the laptop; the revocation replicates on the account stream.
    await net.nodes.get("host")!.store.author("account", {
      kind: "roster_revoke", deviceId: "laptop", cuts: [], reason: "lost_device",
    });
    await net.nodes.get("host")!.replication.localCommitted();
    await net.flush();
    expect(await net.prompt("phone", "after", "assistant")).toBe("sequenced");
    net.errors.length = 0;
    // The revoked device receives nothing further from any enrolled device...
    await net.flush();
    expect(await net.digest("laptop", "assistant")).toBe(before);
    expect(await net.digest("host", "assistant")).not.toBe(before);
    expect(await net.digest("phone", "assistant")).toBe(await net.digest("host", "assistant"));
    // ...and the host and the phone refuse to serve it.
    await expect(net.nodes.get("host")!.store.readFrontier("laptop")).rejects.toThrow(/not authorized/u);
    await expect(net.nodes.get("phone")!.store.readFrontier("laptop")).rejects.toThrow(/not authorized/u);
  }, 60_000);

  it("gives a second desktop signed in to the account the same history, with nothing to join", async () => {
    const net = await mesh(["phone"], ["studio"]);
    const [host, studio] = ["host", "studio"].map(name => net.nodes.get(name)!);
    expect(studio!.store.accountWorkspaceId).toBe(host!.store.accountWorkspaceId);
    await net.connect("host", "phone");
    const write = async (name: string, nodeId: string) => {
      const node = net.nodes.get(name)!;
      await node.store.author("thread:assistant", {
        kind: "turn", conversationId: "assistant", nodeId, parents: await node.store.spineHeads("assistant"), authorDeviceId: name,
        role: "user", authoredHlc: { wallMs: (net.harness.nowMs += 10), counter: 0, deviceId: name }, executorDeviceId: name,
        runId: `run-${nodeId}`, expectedExecutorEpoch: null, text: `Prompt ${nodeId}`, admission: "offline",
      });
      await node.replication.localCommitted();
      await net.flush();
    };
    await write("studio", "from-studio");
    await write("host", "from-host");
    await net.connect("host", "studio");
    for (const name of ["host", "studio", "phone"]) {
      const shown = JSON.stringify(await net.transcript(name, "assistant"));
      expect(shown).toContain("Prompt from-studio");
      expect(shown).toContain("Prompt from-host");
    }
    expect(new Set(await Promise.all(["host", "studio", "phone"].map(name => net.digest(name, "assistant")))).size).toBe(1);
    // Every device wrote its own roster entry and no one else's.
    const account = (await host!.store.readFrontier("studio")).filter(head => head.streamId === "account");
    expect(account.map(head => [head.originDeviceId, head.headSeq])).toEqual([["host", "1"], ["phone", "1"], ["studio", "1"]]);
    expect(net.errors).toEqual([]);
  }, 60_000);

  it("enrolls a device that signs in and replicates to it without any user action", async () => {
    const net = await mesh(["phone"]);
    await net.connect("host", "phone");
    expect(await net.prompt("phone", "first", "assistant")).toBe("sequenced");
    await net.signIn("tablet");
    // The only input is the settled route that OpenRTC reports.
    await net.connect("host", "tablet");
    expect(await net.digest("tablet", "assistant")).toBe(await net.digest("host", "assistant"));
    expect(JSON.stringify(await net.transcript("tablet", "assistant"))).toContain("Prompt first from phone");
    // The tablet then writes like any other device, and the account stays one digest.
    expect(await net.prompt("tablet", "from-tablet", "assistant")).toBe("sequenced");
    expect(new Set(await Promise.all(["host", "phone", "tablet"].map(name => net.digest(name, "assistant")))).size).toBe(1);
    expect(net.errors).toEqual([]);
  }, 60_000);

  it("shows a task started by one desktop on every device and its report in the parent thread, and ignores anyone else's claim", async () => {
    const net = await mesh(["laptop", "phone"]);
    for (const [left, right] of [["host", "laptop"], ["host", "phone"], ["laptop", "phone"]]) await net.connect(left, right);
    const laptop = net.nodes.get("laptop")!;
    const session = { agentId: "assistant", taskId: "t1", title: "Plan the food tour", parentTurnId: "turn-1", deviceId: "laptop", profileId: "assistant-coder" };
    await recordTaskStarted(laptop.store, session);
    // A redelivered offer keeps the first start's attribution.
    await recordTaskStarted(laptop.store, { ...session, parentTurnId: null, profileId: "default" });
    await recordTaskBrief(laptop.store, session, { userMessageId: "brief:t1", runId: "bot:t1", executorEpoch: "epoch-1", brief: "Find three stops." });
    // The brief is already taken (it has a run state), so it is never admitted from the log.
    await laptop.replication.localCommitted();
    await net.flush();
    for (const name of net.nodes.keys()) {
      const view = await net.transcript(name, "assistant:task:t1");
      expect(view.metadata).toMatchObject({ title: "Plan the food tour", task: { startedByDeviceId: "laptop", parentThreadId: "assistant" } });
      const threads = await readLogWorkspace(net.nodes.get(name)!.store, { hostDeviceId: "host", hostEpoch: "epoch-1" });
      expect(threads.find(thread => thread.conversation.conversationId === "assistant:task:t1")?.conversation.task).toEqual({
        taskId: "t1", parentThreadId: "assistant", parentTurnId: "turn-1", profileId: "assistant-coder", startedByDeviceId: "laptop",
      });
      expect(threads.find(thread => thread.conversation.conversationId === "assistant")?.conversation.task).toBeUndefined();
      expect(view.items.flatMap(item => item.kind === "message" ? [[item.message.text, item.message.runState]] : [])).toEqual([["Find three stops.", "running"]]);
    }
    // The executor publishes the worker's completed tool activity in the durable reply.
    const workerTool = { kind: "tool", partId: "tool:p1", status: "final", toolCallId: "p1",
      toolId: "read_file", title: "Read itinerary", toolStatus: "succeeded", summary: null,
      providerId: null, fabricAuditId: null, resultText: "Three available stops." };
    const workerReply = await laptop.store.author("thread:assistant:task:t1", {
      kind: "reply_revision", conversationId: "assistant:task:t1", runId: "bot:t1", replyTo: "brief:t1",
      messageId: "result:t1", executorDeviceId: "laptop", executorEpoch: "epoch-1", revision: "2",
      status: "final", text: "Booked three stops.", parts: [workerTool], finishReason: "stop",
    });
    const workerState = await laptop.store.author("thread:assistant:task:t1", {
      kind: "run_state", conversationId: "assistant:task:t1", runId: "bot:t1", turnNodeId: "brief:t1",
      executorDeviceId: "laptop", executorEpoch: "epoch-1", revision: "2", state: "complete", errorCode: null,
    });
    expect(workerReply.outcome).toBe("applied");
    expect(workerState.outcome).toBe("applied");
    // A phone that claims the laptop's task for itself is stored and ignored.
    await recordTaskReport(net.nodes.get("phone")!.store, { ...session, deviceId: "phone" }, { state: "complete", summary: "forged", nowMs: 1 });
    await recordTaskReport(laptop.store, session, { state: "complete", summary: "Booked three stops.", nowMs: 2 });
    await recordTaskReport(laptop.store, session, { state: "complete", summary: "Booked three stops.", nowMs: 3 });
    for (const name of ["laptop", "phone"]) await net.nodes.get(name)!.replication.localCommitted();
    await net.flush();
    for (const name of net.nodes.keys()) {
      const shown = JSON.stringify(await net.transcript(name, "assistant"));
      expect(shown).toContain("Booked three stops.");
      expect(shown).not.toContain("forged");
      const reports = (await net.transcript(name, "assistant")).items.flatMap(item =>
        item.kind === "message" && (item.message as { taskReport?: unknown }).taskReport ? [item.message.nodeId] : []);
      expect(reports).toEqual(["task-report:t1"]);
      const worker = await net.transcript(name, "assistant:task:t1");
      const reply = worker.items.find(item => item.kind === "message" && item.message.messageId === "result:t1");
      expect(reply).toMatchObject({ kind: "message", message: {
        status: "final", runState: "complete", text: "Booked three stops.", parts: [workerTool],
      } });
    }
    expect(new Set(await Promise.all([...net.nodes.keys()].map(name => net.digest(name, "assistant")))).size).toBe(1);
    expect(net.errors).toEqual([]);
  }, 60_000);
});
