import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import {
  HistoryReplication, NativeReplicationStore, agentExecutorDeviceId, createDeviceSigningIdentity, nativeReplicatedTurns,
  type ConversationWorkspaceEnvelope, type DeviceSigningIdentity, type NativeReplicaRequest, type ProfileTemplate,
} from "@assistant/core/conversation";
import { createNativeProfileOps } from "../../src/settings/profilesClient.js";
import { materializeProfileTemplates } from "../../src/settings/materializeProfileTemplates.js";
import { migrateProfileTemplates } from "../../src/settings/migrateProfileTemplates.js";
import { HermesProfileBridge, hermesProfileRuntimeAvailable } from "./hermesProfileBridge.js";

/** Shared by the replica tests: real native stores over the replica harness, and real Hermes homes. */
export const harnessPath = process.env.ASSISTANT_REPLICA_HARNESS
  ?? fileURLToPath(new URL(`../../../../crates/conversation-store/target/debug/examples/replica_harness${process.platform === "win32" ? ".exe" : ""}`, import.meta.url));
export const harnessAvailable = existsSync(harnessPath);
export { hermesProfileRuntimeAvailable };

const harnesses: ReplicaHarness[] = [];
const bridges: HermesProfileBridge[] = [];
const directories: string[] = [];

export class ReplicaHarness {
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

  close(): Promise<void> {
    if (this.child.exitCode !== null || this.child.signalCode !== null) return Promise.resolve();
    const exited = new Promise<void>(done => this.child.once("exit", () => done()));
    this.child.kill();
    return exited;
  }
}

export interface Device {
  name: string;
  identity: DeviceSigningIdentity;
  store: NativeReplicationStore;
  replication: HistoryReplication;
  /** Desktops own a Hermes home; the phone stores templates but runs no Hermes. */
  bridge?: HermesProfileBridge;
}

/** Stops every harness and Hermes bridge this test started, and deletes its directories. */
export async function closeReplicaFixtures() {
  await Promise.all(harnesses.splice(0).map(harness => harness.close()));
  await Promise.all(bridges.splice(0).map(bridge => bridge.close()));
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
}

const route = (left: string, right: string) => [left, right].sort().join("|");

/** `desk-a` is the roster's first device; `desk-b` and `phone` are enrolled clients of it. */
export async function network(names: readonly string[] = ["desk-a", "desk-b", "phone"]) {
  const harness = new ReplicaHarness();
  harnesses.push(harness);
  const directory = mkdtempSync(join(tmpdir(), "assistant-profile-templates-"));
  directories.push(directory);
  const host0 = names[0]!;
  const clients = names.slice(1);
  const identities = new Map(await Promise.all(names.map(async name => [name, await createDeviceSigningIdentity(name)] as const)));
  const host = identities.get(host0)!;
  await harness.call({ op: "open", device: host0, host: true, path: join(directory, `${host0}.sqlite3`), identity: host });
  // The roster is seeded by the host's paired devices; the replicated roster then admits the rest.
  await harness.call({
    op: "seed_host", device: host0,
    peers: clients.map(name => ({ deviceId: name, publicKey: identities.get(name)!.publicKey })),
  });
  for (const name of clients) {
    await harness.call({
      op: "open", device: name, host: false, path: join(directory, `${name}.sqlite3`), identity: identities.get(name),
      enrolledHost: { hostDeviceId: host0, hostSigningPublicKey: host.publicKey },
    });
  }

  const routes = new Set<string>();
  const queue: ConversationWorkspaceEnvelope[] = [];
  const devices = new Map<string, Device>();
  for (const name of names) {
    const identity = identities.get(name)!;
    const store = name === host0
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
    disconnect(left: string, right: string) { routes.delete(route(left, right)); },
    flush,
    /** A device announces its local commits, as the desktop does after every write, then the network settles. */
    async commitAll() {
      for (const device of devices.values()) await device.replication.localCommitted();
      await flush();
    },
  };
}

/** Starts a desktop's own Hermes home and attaches it to the device. */
export async function startDesktop(device: Device): Promise<void> {
  device.bridge = await HermesProfileBridge.start();
  bridges.push(device.bridge);
}

/** This desktop's materializer, run exactly as the desktop reconciles: migrate once, then apply templates. */
export async function reconcile(device: Device): Promise<void> {
  const bridge = device.bridge!;
  const ops = createNativeProfileOps({ manageModels: command => bridge.manageModels(command) }, {} as never);
  await migrateProfileTemplates(device.store, await bridge.profileIds(), ops.read);
  await materializeProfileTemplates(device.store, ops, await bridge.profileIds());
}

export async function hermesProfile(device: Device, profileId: string) {
  const result = await device.bridge!.call({ operation: "profile_read", profileId }).catch(() => undefined);
  return result?.status === "ok" ? result.profile as { displayName: string; description: string; instructions: string } : undefined;
}

export async function template(device: Device, templateId: string): Promise<ProfileTemplate | undefined> {
  const row = (await device.store.profileTemplates()).find(item => item.kind === "profile_template_put" && item.template.templateId === templateId);
  return row?.kind === "profile_template_put" ? row.template : undefined;
}

