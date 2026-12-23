import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import {
  HistoryReplication, NativeReplicationStore, createDeviceSigningIdentity, nativeReplicatedTurns,
  type ConversationWorkspaceEnvelope, type DeviceSigningIdentity, type NativeReplicaRequest,
} from "@assistant/core/conversation";

/** The Rust replica harness (`cargo build -p assistant-conversation-store --example replica_harness --features replica-harness`). */
export const replicaHarnessPath = process.env.ASSISTANT_REPLICA_HARNESS
  ?? fileURLToPath(new URL(`../../../../crates/conversation-store/target/debug/examples/replica_harness${process.platform === "win32" ? ".exe" : ""}`, import.meta.url));
export const replicaHarnessAvailable = existsSync(replicaHarnessPath);

export class ReplicaHarness {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  private next = 0;
  nowMs = 1_764_000_000_000;

  constructor() {
    this.child = spawn(replicaHarnessPath, [], { stdio: ["pipe", "pipe", "pipe"] });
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
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.child.stdin.write(JSON.stringify({ ...message, id }) + "\n");
    });
  }

  invoke(device: string) {
    return (request: NativeReplicaRequest) => this.call({ op: "execute", device, request, nowMs: (this.nowMs += 1) });
  }

  close(): Promise<void> {
    if (this.child.exitCode !== null || this.child.signalCode !== null) return Promise.resolve();
    const exited = new Promise<void>(done => this.child.once("exit", () => done()));
    this.child.kill();
    return exited;
  }
}

export interface AgentThreadDevice {
  name: string;
  identity: DeviceSigningIdentity;
  store: NativeReplicationStore;
  replication: HistoryReplication;
}

/**
 * Real signed replicas over the Rust store, one SQLite file per device. The first
 * device is the roster's host; the others are its enrolled clients. Only the route
 * layer is simulated: a route is up or down, nothing is dialed.
 */
export async function agentThreadNetwork(names: readonly string[]) {
  const harness = new ReplicaHarness();
  const directory = mkdtempSync(join(tmpdir(), "assistant-agent-thread-"));
  const [hostName, ...clients] = names;
  const identities = new Map(await Promise.all(names.map(async name => [name, await createDeviceSigningIdentity(name)] as const)));
  const host = identities.get(hostName!)!;
  await harness.call({ op: "open", device: hostName, host: true, path: join(directory, `${hostName}.sqlite3`), identity: host });
  await harness.call({
    op: "seed_host", device: hostName,
    peers: clients.map(name => ({ deviceId: name, publicKey: identities.get(name)!.publicKey })),
  });
  for (const name of clients) {
    await harness.call({
      op: "open", device: name, host: false, path: join(directory, `${name}.sqlite3`), identity: identities.get(name),
      enrolledHost: { hostDeviceId: hostName, hostSigningPublicKey: host.publicKey },
    });
  }

  const routes = new Set<string>();
  const route = (left: string, right: string) => [left, right].sort().join("|");
  const queue: ConversationWorkspaceEnvelope[] = [];
  const devices = new Map<string, AgentThreadDevice>();
  for (const name of names) {
    const identity = identities.get(name)!;
    const store = name === hostName
      ? await NativeReplicationStore.open(harness.invoke(name), "account-uid", "Desk A")
      : await NativeReplicationStore.open(harness.invoke(name), "account-uid", name);
    const replication = new HistoryReplication({
      identity, store,
      settledPeer: deviceId => routes.has(route(name, deviceId))
        ? { deviceId, pairingEpoch: "current", signingPublicKey: identities.get(deviceId)!.publicKey } : undefined,
      settledDeviceIds: () => names.filter(other => other !== name && routes.has(route(name, other))),
      send: async envelope => {
        if (!routes.has(route(name, envelope.targetDeviceId))) throw new Error("Partitioned");
        queue.push(envelope);
      },
      turns: nativeReplicatedTurns(store),
    });
    devices.set(name, { name, identity, store, replication });
  }

  async function flush() {
    for (let remaining = 5_000; queue.length; remaining -= 1) {
      if (remaining === 0) throw new Error("Replication did not settle");
      const envelope = queue.shift()!;
      if (!routes.has(route(envelope.senderDeviceId, envelope.targetDeviceId))) continue;
      await devices.get(envelope.targetDeviceId)!.replication.receive(envelope);
    }
  }

  return {
    device: (name: string) => devices.get(name)!,
    async connect(left: string, right: string) {
      routes.add(route(left, right));
      await devices.get(left)!.replication.peerReady(right);
      await devices.get(right)!.replication.peerReady(left);
      await flush();
    },
    flush,
    /** Every device announces its local commits, as the app does after each write, then the network settles. */
    async commitAll() {
      for (const device of devices.values()) await device.replication.localCommitted();
      await flush();
    },
    async close() {
      await harness.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}
