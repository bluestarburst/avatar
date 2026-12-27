import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_AGENT_ID, InMemoryExecutorStore, createDeviceSigningIdentity, transcriptMessages,
  type ConversationWireMessage, type DeviceSigningIdentity, type PairedDeviceRecord,
} from "@assistant/core/conversation";
import { createHarnessId, harnessDescriptorSchema, type DeviceModelCatalog, type HarnessWireMessage } from "@assistant/core/harness-fleet";
import type { BrowserFilesHandlers, BrowserMeshSnapshot, FilesLink } from "@assistant/core/browser";
import type { HarnessAdapter, HarnessEvent, PermissionDecision } from "../../../../packages/adapters/src/harnessAdapter.js";
import { HermesHarnessCommandExecutor } from "../../../../packages/adapters/src/hermes/commandExecutor.js";
import type { HermesManagementAdapter } from "../../../../packages/adapters/src/hermes/managementAdapter.js";
import { createAssistantConversationAssembly, type AssistantConversationAssembly } from "../../../desktop/src/assistantConversationAssembly.js";
import { admitUserScopedDevice, canonicalJwk, rejectUserScopedDeviceEnrollment } from "../../../desktop/src/deviceEnrollmentHost.js";
import { createDesktopHistoryReplication, type DesktopHistoryReplication } from "../../../desktop/src/replicatedHistory/desktopHistoryReplication.js";
import { seedDefaultProfiles } from "../../../desktop/src/settings/defaultProfileTemplates.js";
import type { EnrolledComputerKey, EnrolledHost, MobileDeviceEnrollmentPersistence } from "../../src/deviceEnrollmentClient.js";
import { ReplicaHarness } from "./agentThreadReplica.js";
import { linkPhoneFiles, type ComputerFiles } from "./phoneFiles.js";

/**
 * One account: a phone and the computers that run Hermes for it. The phone client,
 * the desktop's conversation, enrollment, replication and fleet services, and the
 * Rust history store are the shipped ones. Simulated: the OpenRTC link (a route is
 * up or down; messages cross it as JSON) and Hermes with its models.
 */
export const ACCOUNT_ID = "account-uid";
const PHONE = "phone";
type DeviceRecord = BrowserMeshSnapshot["connectedDevices"][number];
type Wire = { conversation: ConversationWireMessage } | { harness: HarnessWireMessage };

function deviceRecord(deviceId: string): DeviceRecord {
  const host = deviceId !== PHONE;
  return {
    deviceId, displayName: deviceId, platform: host ? "windows" : "ios", arch: "test", hostname: deviceId,
    trust: "paired", lastSeenAt: new Date().toISOString(),
    capabilities: (host ? ["assistant.conversation.v1", "assistant.harness.v1"] : ["assistant.mobile.presence"]).map(id => ({
      id, label: id, kind: host ? "host" : "client", permissions: ["read"], risk: "low", inputSchema: {}, policy: "allow",
      source: "test", staleAfterMs: 120_000, observedAt: new Date().toISOString(),
    })),
  } as unknown as DeviceRecord;
}

/** Hermes as the desktop sees it: answers a prompt, and asks before a request that deletes something. */
class ScriptedHermes {
  readonly metadata = { id: "hermes-test", name: "Hermes", version: "1", hosting: "desktop" as const,
    capabilities: { sessions: true, sessionLoad: true, streaming: true, cancellation: true, permissions: true, toolBroker: true, crashRecovery: true } };
  readonly prompts: string[] = [];
  readonly decisions: PermissionDecision[] = [];
  /** Set to keep a reply unfinished after its first words. */
  hold?: Promise<void>;
  /** Set to end every prompt with an error and no answer. */
  failing = false;
  private decided?: () => void;
  private sessions = 0;
  constructor(private readonly computer: string) {}
  async doctor() { return { ready: true, installed: true, message: "ready", missingSetup: [] }; }
  async diagnostics() { return { healthy: true, running: true, recoverable: true, details: {} }; }
  async start() {}
  async stop() {}
  async recover() {}
  async configureToolBroker() {}
  async cancel() {}
  async listSessions() { return []; }
  async createSession() { return `${this.computer}-session-${++this.sessions}`; }
  async loadSession(sessionId: string) { return { sessionId }; }
  async respondToPermission(_requestId: string, decision: PermissionDecision) {
    this.decisions.push(decision);
    this.decided?.();
  }
  async *prompt(sessionId: string, input: { text: string; requestId: string }): AsyncIterable<HarnessEvent> {
    const base = { sessionId, requestId: input.requestId };
    this.prompts.push(input.text);
    if (this.failing) throw new Error("Hermes stopped");
    if (input.text.startsWith("delete")) {
      const decided = new Promise<void>(resolve => { this.decided = resolve; });
      yield { kind: "permission", ...base, permissionRequestId: `permission-${this.prompts.length}`, payload: {
        jsonrpc: "2.0", id: this.prompts.length, method: "session/request_permission",
        params: { sessionId, toolCall: { toolCallId: "tool-1", title: "Run a command", rawInput: { command: "rm old-notes.txt", description: "Run a command" } },
          options: [{ optionId: "allow_once", kind: "allow_once", name: "Allow once" }, { optionId: "deny", kind: "reject_once", name: "Deny" }] },
      } } as HarnessEvent;
      await decided;
    }
    yield { kind: "message", ...base, text: `${this.computer} says` } as HarnessEvent;
    await this.hold;
    yield { kind: "complete", ...base, text: `${this.computer} says: done with "${input.text}"` } as HarnessEvent;
  }
}

function modelCatalog(deviceId: string): DeviceModelCatalog {
  const model = `${deviceId}-model`;
  return { version: 1, deviceId, defaultChatModel: { version: 1, provider: "llamacpp", connectionId: "llamacpp", model },
    connections: [{ connectionId: "llamacpp", provider: "llamacpp", name: "Avatar llama.cpp", kind: "local", configured: true, models: [{ model, ready: true }] }],
  };
}

export interface Computer {
  name: string;
  hermes: ScriptedHermes;
  history: DesktopHistoryReplication;
  assembly: AssistantConversationAssembly;
  shared: ComputerFiles;
  /** Set to answer enrollment requests only once it resolves. Everything else is still handled. */
  holdEnrollment?: Promise<void>;
}

export async function createAccount(computerNames: readonly string[]) {
  const store = new ReplicaHarness();
  const directory = mkdtempSync(join(tmpdir(), "avatar-phone-and-computers-"));
  const names = [...computerNames, PHONE];
  /** Devices OpenRTC still knows in this account. */
  const known = new Set(names);
  const identities = new Map<string, DeviceSigningIdentity>(await Promise.all(names.map(async name => [name, await createDeviceSigningIdentity(name)] as const)));
  let clock = 0;
  /** The stores run on the real clock, like the apps. */
  const invoke = (device: string) => (request: unknown) =>
    store.call({ op: "execute", device, request, nowMs: (clock = Math.max(clock + 1, Date.now())) });

  const routes = new Set<string>();
  const link = (left: string, right: string) => [left, right].sort().join("|");
  const connected = (left: string, right: string) => routes.has(link(left, right));
  let revision = 0;
  const computers = new Map<string, Computer>();
  /** Failures while a device handled a message on a link that stayed up. Nothing in these tests expects one. */
  const failures: unknown[] = [];
  const inboxes = new Map<string, Promise<void>>();
  const handlers = new Map<string, (wire: Wire) => Promise<void>>();
  async function send(from: string, to: string, wire: Wire): Promise<void> {
    if (!connected(from, to)) throw new Error(`Conversation target ${to} is not currently routable.`);
    const received = JSON.parse(JSON.stringify(wire)) as Wire;
    const previous = inboxes.get(to) ?? Promise.resolve();
    // Handled in order, but never inside the sender's call.
    inboxes.set(to, previous.then(async () => {
      await new Promise<void>(resolve => setImmediate(resolve));
      if (!connected(from, to)) return;
      const linkRevision = revision;
      // A link cut while the message is being handled refuses the rest of the exchange.
      try { await handlers.get(to)?.(received); } catch (error) {
        // A computer greets a phone it just enrolled while the phone is still saving that computer's key. The phone
        // refuses the greeting and sends its own once the key is saved, so tests assert that every device converged.
        const greeting = "conversation" in received && received.conversation.type === "workspace"
          && received.conversation.payload.payload.kind === "replica_heads" && (error as Error).message === "Replication peer is unavailable.";
        if (linkRevision === revision && !greeting) failures.push(error);
      }
    }));
  }

  function snapshot(device: string): BrowserMeshSnapshot {
    const peers = names.filter(name => name !== device && connected(device, name)).map(deviceRecord);
    const hosts = peers.filter(peer => peer.deviceId !== PHONE);
    return { localDevice: deviceRecord(device), connectedDevices: peers, llmDevices: [], conversationHosts: hosts,
      conversationHostCandidates: hosts, applicationRouteRevision: revision, knownDeviceIds: [...known] };
  }

  // Desktops of an account enroll each other when they meet; here they already have.
  const desktopPairing = (host: string, peer: string): PairedDeviceRecord => ({
    deviceId: peer, hostDeviceId: host, signingPublicKey: canonicalJwk(identities.get(peer)!.publicKey),
    pairingEpoch: `epoch-${link(host, peer)}`, pairedAt: new Date().toISOString(),
  });

  for (const name of computerNames) {
    const identity = identities.get(name)!;
    const peers = computerNames.filter(other => other !== name);
    await store.call({ op: "open", device: name, host: true, path: join(directory, `${name}.sqlite3`), identity });
    await store.call({ op: "seed_host", device: name, peers: [] });
    const listPairedDevices = async () => await store.call({ op: "paired_devices", device: name }) as PairedDeviceRecord[];
    const getPairedDevice = async (deviceId: string) => (await listPairedDevices()).find(device => device.deviceId === deviceId) ?? null;
    const storePairedDevice = async (record: PairedDeviceRecord) => {
      await store.call({ op: "enroll", device: name, record });
      return true;
    };
    for (const peer of peers) await storePairedDevice(desktopPairing(name, peer));
    let assembly!: AssistantConversationAssembly;
    const history = await createDesktopHistoryReplication({
      invoke: invoke(name), accountId: ACCOUNT_ID, hostDeviceId: name, hostDisplayName: name,
      listPairedDevices, routes: () => snapshot(name),
      send: envelope => send(name, envelope.targetDeviceId, { conversation: { type: "workspace", payload: envelope } }),
      committed: async () => { await assembly?.protocol.replicaLocalCommitted(); },
    });
    const hermes = new ScriptedHermes(name);
    assembly = await createAssistantConversationAssembly({
      accountId: ACCOUNT_ID,
      service: {
        // The session reservation reads the desktop's own execution tables, which have their own Rust tests.
        repository: new InMemoryExecutorStore(), harness: hermes as unknown as HarnessAdapter, hostDeviceId: name,
        replicatedExecution: { ...history.execution!, reserveSessionRun: async () => ({ decision: "ready" }) },
        onCommitted: async () => { await Promise.all([assembly?.protocol.publishCommitted(), assembly?.controller.refresh()]); },
        onStream: async event => {
          assembly?.controller.applyStream(event);
          await assembly?.protocol.publishStream(event);
        },
      },
      protocol: {
        hostIdentity: identity, replication: history.protocolOptions,
        getPairedDevice: async deviceId => await getPairedDevice(deviceId) ?? undefined, listPairedDevices,
        send: envelope => send(name, envelope.targetDeviceId, { conversation: { type: "workspace", payload: envelope } }),
        readRecentHistory: async (conversationId, maxItems) => {
          const transcript = await history.transcript(conversationId);
          return transcript ? transcriptMessages(transcript.items).slice(-maxItems) : [];
        },
      },
      readLog: history.readLog,
    });
    const authorityEpoch = `authority-${name}`;
    const profile = harnessDescriptorSchema.parse({
      harnessId: createHarnessId(name, "default"), profileId: "default", hostDeviceId: name, authorityEpoch,
      displayName: `Avatar on ${name}`, status: "ready", features: [], revision: 1, updatedAt: new Date().toISOString(),
      selectedModel: `${name}-model`, availableModels: [`${name}-model`],
    });
    const fleet = new HermesHarnessCommandExecutor({
      hostDeviceId: name, harnessId: profile.harnessId, profileId: "default", authorityEpoch,
      management: { modelCatalog: async () => modelCatalog(name) } as unknown as HermesManagementAdapter,
      listHarnesses: async () => [profile],
      authorizeSender: async deviceId => {
        const device = await getPairedDevice(deviceId);
        return Boolean(device && !device.revokedAt);
      },
    });
    handlers.set(name, async wire => {
      if ("harness" in wire) {
        if (wire.harness.type !== "command") return;
        const outcome = await fleet.execute(wire.harness);
        await send(name, wire.harness.senderDeviceId, { harness: outcome.ack });
        await send(name, wire.harness.senderDeviceId, { harness: outcome.result });
        return;
      }
      const message = wire.conversation;
      if (message.type === "workspace") return assembly.protocol.handleEnvelope(message.payload);
      if (message.type !== "device_enrollment_request") return;
      const hold = computers.get(name)!.holdEnrollment;
      if (hold) void hold.then(() => enroll(message.payload)).catch(error => failures.push(error));
      else await enroll(message.payload);
    });
    const enroll = async (request: Extract<ConversationWireMessage, { type: "device_enrollment_request" }>["payload"]) => {
      const response = await admitUserScopedDevice({ request, identity,
        hostEpoch: assembly.service.workspaceMetadata!.hostEpoch, harnessAuthorityEpoch: authorityEpoch },
        { get: getPairedDevice, store: storePairedDevice })
        .then(enrolled => enrolled.response, (error: Error) => rejectUserScopedDeviceEnrollment({ request, identity, message: error.message }));
      await send(name, request.senderDeviceId, { conversation: { type: "device_enrollment_result", payload: response } });
      await history.refreshPairings();
      await settle(name);
    };
    computers.set(name, { name, hermes, history, assembly, shared: { files: new Map(), searchOn: true, asked: [] } });
  }

  async function settle(name: string): Promise<void> {
    const computer = computers.get(name)!;
    for (const peer of computer.history.newlySettledPeers(snapshot(name))) await computer.assembly.protocol.replicaPeerReady(peer);
  }

  // The phone's keychain and database outlive the app, so a relaunch reads what the last run saved.
  const saved: { identity: DeviceSigningIdentity | null; host: EnrolledHost | null; computers: EnrolledComputerKey[] } =
    { identity: identities.get(PHONE)!, host: null, computers: [] };
  let phoneStoreOpen = false;
  const persistence: MobileDeviceEnrollmentPersistence = {
    loadIdentity: () => saved.identity,
    storeIdentity: identity => { saved.identity = identity; },
    loadHost: () => saved.host,
    async storeHost(host) {
      saved.host = host;
      if (!phoneStoreOpen) {
        phoneStoreOpen = true;
        await store.call({ op: "open", device: PHONE, host: false, path: join(directory, "phone.sqlite3"), identity: saved.identity,
          enrolledHost: { hostDeviceId: host.hostDeviceId, hostSigningPublicKey: host.hostSigningPublicKey } });
      } else {
        await store.call({ op: "enroll_computer", device: PHONE, computer: { deviceId: host.hostDeviceId, publicKey: host.hostSigningPublicKey } });
      }
    },
    clearHost: () => { saved.host = null; saved.computers = []; },
    loadComputers: () => saved.computers,
    async storeComputers(next) {
      saved.computers = next;
      for (const computer of next) {
        await store.call({ op: "enroll_computer", device: PHONE, computer: { deviceId: computer.hostDeviceId, publicKey: computer.hostSigningPublicKey } });
      }
    },
  };

  const fileLinks = new Map<string, ReturnType<typeof linkPhoneFiles>>();
  const listeners = new Set<() => void>();
  /** What `createAssistantBrowserOpenRtcControlPlane` returns to the phone. */
  function phonePlane(config: { onConversationMessage?(message: ConversationWireMessage): unknown; onHarnessMessage?(message: HarnessWireMessage): unknown; files?: BrowserFilesHandlers }) {
    for (const file of fileLinks.values()) file.close();
    fileLinks.clear();
    for (const [name, { shared }] of computers) if (config.files) {
      fileLinks.set(name, linkPhoneFiles({ phone: PHONE, computer: name, handlers: config.files, identity: identities.get(name)!, shared, connected: () => connected(PHONE, name),
        paired: async deviceId => (await store.call({ op: "paired_devices", device: name }) as PairedDeviceRecord[]).find(device => device.deviceId === deviceId) ?? null }));
    }
    handlers.set(PHONE, async wire => {
      if ("harness" in wire) await config.onHarnessMessage?.(wire.harness);
      else await config.onConversationMessage?.(wire.conversation);
    });
    return {
      start: async () => {}, stop: async () => { listeners.clear(); }, updateAuth: async () => {}, signalActivity: () => {},
      subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
      getSnapshot: () => snapshot(PHONE),
      async waitForConversationTarget(target: string) {
        if (!connected(PHONE, target)) throw new Error(`Conversation target ${target} is not currently routable.`);
      },
      sendConversationWorkspaceEnvelope: (envelope: Extract<ConversationWireMessage, { type: "workspace" }>["payload"]) =>
        send(PHONE, envelope.targetDeviceId, { conversation: { type: "workspace", payload: envelope } }),
      sendConversationDeviceEnrollmentRequest: (request: Extract<ConversationWireMessage, { type: "device_enrollment_request" }>["payload"]) =>
        send(PHONE, request.targetDeviceId, { conversation: { type: "device_enrollment_request", payload: request } }),
      requestFiles: ((deviceId, message, limits) => fileLinks.get(deviceId)!.request(message, limits)) as FilesLink["requestFiles"],
      sendHarnessMessage: (message: HarnessWireMessage) => send(PHONE, message.targetDeviceId, { harness: message }),
    };
  }

  async function routesChanged(...affected: string[]): Promise<void> {
    revision += 1;
    for (const name of affected) if (computers.has(name)) await settle(name);
    for (const listener of [...listeners]) listener();
  }

  for (const [index, name] of computerNames.entries()) for (const other of computerNames.slice(index + 1)) routes.add(link(name, other));
  await seedDefaultProfiles(computers.get(computerNames[0]!)!.history.store);
  // The first computer of the list answers whenever it can; the next one stands in for it.
  await computers.get(computerNames[0]!)!.history.store.putModelConfig({ configId: "default", name: "Default",
    entries: computerNames.map(deviceId => ({ kind: "local" as const, deviceId, engine: "llamacpp", model: `${deviceId}-model` })) });
  await routesChanged(...computerNames);

  return {
    computer: (name: string) => computers.get(name)!,
    phonePlane, persistence, failures,
    phoneInvoke: invoke(PHONE),
    async connectPhone(name: string) { routes.add(link(PHONE, name)); await routesChanged(name); },
    async disconnectPhone(name: string) { routes.delete(link(PHONE, name)); await routesChanged(name); },
    /** The computer leaves the account for good, as when it is reinstalled under a new id. */
    async forgetComputer(name: string) { known.delete(name); routes.delete(link(PHONE, name)); await routesChanged(name); },
    /** Devices → Revoke on a computer. */
    async revokePhone(name: string) {
      await store.call({ op: "revoke_pairing", device: name, peer: PHONE, at: new Date().toISOString() });
      await computers.get(name)!.history.refreshPairings();
    },
    /** What Devices lists for the phone on a computer. */
    async phoneAccess(name: string) {
      return (await store.call({ op: "paired_devices", device: name }) as PairedDeviceRecord[]).find(device => device.deviceId === PHONE);
    },
    /** Devices → Allow access again on a computer. */
    async allowPhone(name: string) {
      const expectedRevokedAt = (await this.phoneAccess(name))!.revokedAt;
      const result = await invoke(name)({ type: "restore_device", deviceId: PHONE, expectedRevokedAt });
      await computers.get(name)!.history.refreshPairings();
      await settle(name);
      return result;
    },
    /** What a device shows in the main thread. */
    async thread(transcript: Promise<{ items: Parameters<typeof transcriptMessages>[0] } | null>) {
      return transcriptMessages((await transcript)?.items ?? []).map(({ role, text, executorDeviceId }) => ({ role, text, executorDeviceId }));
    },
    async close() {
      for (const file of fileLinks.values()) file.close();
      for (const computer of computers.values()) await computer.assembly.dispose();
      await Promise.all(inboxes.values());
      await store.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

export type Account = Awaited<ReturnType<typeof createAccount>>;
export { DEFAULT_AGENT_ID };
