import { voiceCallOf } from "@assistant/beautiful-ui/site/voiceCalls";
import { describe, expect, it, vi } from "vitest";
import type { NativeReplicaRequest, PairedDeviceRecord } from "@assistant/core/conversation";
import {
  acceptedTurnPrompt, createDesktopHistoryReplication,
} from "../src/replicatedHistory/desktopHistoryReplication.js";

const key = JSON.stringify({ kty: "EC", crv: "P-256", x: "x", y: "y" });
const record = (deviceId: string, revokedAt?: string): PairedDeviceRecord => ({
  deviceId, hostDeviceId: "host", signingPublicKey: key, pairingEpoch: `epoch-${deviceId}`, pairedAt: "2026-11-01T00:00:00.000Z",
  ...(revokedAt ? { revokedAt } : {}),
});

function nativeStore() {
  const requests: NativeReplicaRequest[] = [];
  const status = { accountWorkspaceId: "aw-1", localDeviceId: "host", writerId: "host", authoringBlocked: false };
  return {
    requests,
    invoke: async (request: NativeReplicaRequest): Promise<unknown> => {
      requests.push(request);
      return request.type === "initialize" ? status : null;
    },
  };
}

describe("desktop replicated history wiring", () => {
  it("joins the account workspace, then replicates only with paired devices on settled routes", async () => {
    const native = nativeStore();
    let routes = { connectedDevices: [{ deviceId: "phone" }, { deviceId: "stranger" }], applicationRouteRevision: 1 };
    const history = await createDesktopHistoryReplication({
      invoke: native.invoke, accountId: "account-uid", hostDeviceId: "host", hostDisplayName: "Desktop",
      listPairedDevices: async () => [record("phone"), record("laptop"), record("lost", "2026-11-02T00:00:00.000Z")],
      routes: () => routes, send: async () => undefined, committed: async () => undefined,
    });
    expect(native.requests.map(request => request.type)).toEqual(["initialize"]);
    const options = history.protocolOptions;
    // Unpaired and revoked devices are never replication peers.
    expect(options.settledPeer("stranger")).toBeUndefined();
    expect(options.settledPeer("lost")).toBeUndefined();
    // A paired device is a peer only while OpenRTC reports its route.
    expect(options.settledPeer("phone")).toEqual({ deviceId: "phone", signingPublicKey: JSON.parse(key), pairingEpoch: "epoch-phone" });
    expect(options.settledPeer("laptop")).toBeUndefined();
    expect(options.settledDeviceIds()).toEqual(["phone"]);
    // Readiness: each settled paired peer once per observed route change.
    expect(history.newlySettledPeers(routes)).toEqual(["phone"]);
    expect(history.newlySettledPeers(routes)).toEqual([]);
    routes = { connectedDevices: [{ deviceId: "phone" }, { deviceId: "laptop" }], applicationRouteRevision: 1 };
    expect(history.newlySettledPeers(routes)).toEqual(["laptop"]);
    routes = { ...routes, applicationRouteRevision: 2 };
    expect(history.newlySettledPeers(routes)).toEqual(["phone", "laptop"]);
  });

  it("streams live conversation subscriptions only to desktop peers, not phone or browser controllers", async () => {
    const native = nativeStore();
    const history = await createDesktopHistoryReplication({
      invoke: native.invoke, accountId: "account-uid", hostDeviceId: "host", hostDisplayName: "Desktop",
      listPairedDevices: async () => [record("phone"), record("browser-tab"), record("macbook")],
      routes: () => ({
        connectedDevices: [
          { deviceId: "phone", platform: "ios" },
          { deviceId: "browser-tab", platform: "browser" },
          { deviceId: "macbook", platform: "macos" },
          { deviceId: "android-phone", platform: "android" },
        ],
      }),
      send: async () => undefined, committed: async () => undefined,
    });
    const streams = history.protocolOptions.streamsConversations!;
    expect(streams("phone")).toBe(false);
    expect(streams("browser-tab")).toBe(false);
    expect(streams("android-phone")).toBe(false);
    expect(streams("macbook")).toBe(true);
  });

  it("answers the run rules from the native store and records an overtaken turn", async () => {
    const native = nativeStore();
    let admissions = 0;
    const committed = vi.fn(async () => undefined);
    const history = await createDesktopHistoryReplication({
      invoke: async request => {
        if (request.type === "run_admission") {
          native.requests.push(request);
          return { decision: admissions++ === 0 ? "incomplete" : "not_run_diverged" };
        }
        if (request.type === "author") {
          native.requests.push(request);
          return { entry: {}, outcome: { outcome: "applied", head: null } };
        }
        return native.invoke(request);
      },
      accountId: "account-uid", hostDeviceId: "host", hostDisplayName: "Desktop", listPairedDevices: async () => [],
      routes: () => ({ connectedDevices: [] }), send: async () => undefined, committed,
    });
    const run = { conversationId: "trip", runId: "run-1", userMessageId: "node-1" };
    const changes = vi.fn();
    history.execution!.subscribe!(changes);
    native.requests.length = 0;
    // The store alone judges a turn's ancestry; nothing is copied into it first.
    await expect(history.execution!.readRunAdmission(run)).resolves.toBe("incomplete");
    expect(native.requests.map(request => request.type)).toEqual(["run_admission"]);
    native.requests.length = 0;
    await history.execution!.recordDiverged(run, "epoch");
    expect(native.requests).toEqual([{ type: "author", streamId: "thread:trip", event: {
      kind: "run_state", conversationId: "trip", runId: "run-1", turnNodeId: "node-1", executorDeviceId: "host",
      executorEpoch: "epoch", revision: "1", state: "not_run_diverged", errorCode: null,
    } }]);
    expect(committed).toHaveBeenCalledOnce();
    expect(changes).toHaveBeenCalledTimes(1);
  });

  it("re-reads the paired devices and signs the roster when a device is enrolled or revoked", async () => {
    const native = nativeStore();
    let paired = [record("phone")];
    const history = await createDesktopHistoryReplication({
      invoke: native.invoke, accountId: "account-uid", hostDeviceId: "host", hostDisplayName: "Desktop", listPairedDevices: async () => paired,
      routes: () => ({ connectedDevices: [{ deviceId: "phone" }, { deviceId: "laptop" }] }), send: async () => undefined, committed: async () => undefined,
    });
    expect(history.protocolOptions.settledPeer("laptop")).toBeUndefined();
    native.requests.length = 0;
    paired = [record("phone"), record("laptop")];
    await history.refreshPairings();
    expect(native.requests).toEqual([{ type: "sync_roster", hostDisplayName: "Desktop" }]);
    expect(history.protocolOptions.settledPeer("laptop")).toMatchObject({ deviceId: "laptop" });
    paired = [record("phone"), record("laptop", "2026-11-02T00:00:00.000Z")];
    await history.refreshPairings();
    expect(history.protocolOptions.settledPeer("laptop")).toBeUndefined();
  });

  it("does not fence local prompts while this database may not author", async () => {
    const history = await createDesktopHistoryReplication({
      invoke: async request => request.type === "initialize"
        ? { accountWorkspaceId: "aw-1", localDeviceId: "host", writerId: "host", authoringBlocked: true } : null,
      accountId: "account-uid", hostDeviceId: "host", hostDisplayName: "Desktop", listPairedDevices: async () => [],
      routes: () => ({ connectedDevices: [] }), send: async () => undefined, committed: async () => undefined,
    });
    expect(history.execution).toBeUndefined();
  });

  it.each([
    { spawn: ["workstation"], connected: [], executor: "workstation" },
    { spawn: ["offline", "workstation"], connected: ["workstation"], executor: "workstation" },
    { spawn: ["host", "workstation"], connected: ["workstation"], executor: "host" },
    { spawn: [], connected: ["workstation"], executor: "workstation" },
    { spawn: [], connected: [], executor: "host" },
  ])("queues for $executor with preferred computers $spawn and connected computers $connected", async ({ spawn, connected, executor }) => {
    const native = nativeStore();
    const committed = vi.fn(async () => undefined);
    const history = await createDesktopHistoryReplication({
      invoke: async request => {
        if (request.type === "profile_templates") return [{
          kind: "profile_template_put", template: {
            templateId: "assistant-companion", displayName: "Assistant", description: "", instructions: "",
            protected: true, spawnDeviceIds: spawn, modelConfigId: "default", startingTemplate: null,
          },
        }];
        if (request.type === "model_configs") return [{
          kind: "model_config_put", configId: "default", name: "Default",
          entries: [
            { kind: "local", deviceId: "workstation", engine: "llamacpp", model: "inkling-2-mini" },
            { kind: "local", deviceId: "host", engine: "ollama", model: "test-model" },
          ],
        }];
        if (request.type === "spine_heads") return ["genesis:assistant-companion"];
        if (request.type === "author") {
          native.requests.push(request);
          return { entry: {}, outcome: { outcome: "applied", head: null } };
        }
        return native.invoke(request);
      },
      accountId: "account-uid", hostDeviceId: "host", hostDisplayName: "MacBook",
      listPairedDevices: async () => [record("workstation")],
      routes: () => ({ connectedDevices: connected.map(deviceId => ({ deviceId })) }), send: async () => undefined, committed,
    });
    expect(await history.hasRemoteExecutor("assistant-companion")).toBe(executor === "workstation" && connected.includes(executor));
    await history.execution!.submitLocalTurn("assistant-companion", "Use Windows-Host");
    expect(native.requests).toContainEqual(expect.objectContaining({
      type: "author", streamId: "thread:assistant-companion", event: expect.objectContaining({
        kind: "turn", authorDeviceId: "host", executorDeviceId: executor, admission: "offline",
      }),
    }));
    expect(committed).toHaveBeenCalledOnce();
    // What is said in a call, and the run that answers it, carry the call in their ids.
    const spoken = await history.execution!.submitLocalTurn("assistant-companion", "Hello", "call-1");
    expect([spoken.nodeId, spoken.runId].map(id => voiceCallOf(id))).toEqual([{ callId: "call-1", end: false }, { callId: "call-1", end: false }]);
  });

  it("commits an accepted turn under its node and run ids so re-delivery is idempotent", async () => {
    const turn = {
      kind: "turn" as const, conversationId: "trip", nodeId: "node-1", parents: ["genesis:trip"], authorDeviceId: "phone",
      role: "user" as const, authoredHlc: { wallMs: 1, counter: 0, deviceId: "phone" }, executorDeviceId: "host",
      runId: "run-1", expectedExecutorEpoch: "epoch", text: "Hello", admission: "sequenced" as const, authorSignature: "sig",
    };
    const first = await acceptedTurnPrompt(turn, 10);
    const again = await acceptedTurnPrompt(turn, 20);
    expect(first).toMatchObject({ commandId: "node-1", userMessageId: "node-1", runId: "run-1", senderDeviceId: "phone" });
    expect(again.subjectDigest).toBe(first.subjectDigest);
    expect(again.assistantMessageId).toBe(first.assistantMessageId);
    await expect(acceptedTurnPrompt({ ...turn, role: "system", runId: null }, 0)).rejects.toThrow();
  });

  it("records a Hermes worker as a task thread and its report in the parent thread, once", async () => {
    const native = nativeStore();
    const base = native.invoke;
    // The source run's user turn is in the parent thread.
    const reported = new Set<string>(["turn-1"]);
    const authored: Extract<NativeReplicaRequest, { type: "author" }>[] = [];
    const invoke = async (request: NativeReplicaRequest): Promise<unknown> => {
      if (request.type === "has_spine_nodes") return request.nodeIds.every(id => reported.has(id));
      if (request.type === "spine_heads") return ["genesis:assistant"];
      if (request.type === "author") {
        authored.push(request);
        if (request.event.kind === "turn") reported.add(request.event.nodeId);
        return { entry: {}, outcome: { outcome: "applied", head: { streamId: request.streamId, originDeviceId: "host", headSeq: "1", headDigest: "a".repeat(64) } } };
      }
      return base(request);
    };
    const history = await createDesktopHistoryReplication({
      invoke, accountId: "account-uid", hostDeviceId: "host", hostDisplayName: "Desktop", listPairedDevices: async () => [],
      routes: () => ({ connectedDevices: [] }), send: async () => undefined, committed: async () => undefined,
    });
    native.requests.length = 0;
    const record = history.execution!.recordTask!;
    const started = { userMessageId: "brief:t1", runId: "bot:t1", executorEpoch: "epoch-1" };
    await record({ phase: "started", taskId: "t1", parentThreadId: "assistant", brief: "Book the tour then confirm", ...started,
      parentTurnId: "turn-1", profileId: "assistant-coder" });
    await record({ phase: "finished", taskId: "t1", parentThreadId: "assistant", brief: "Book the tour then confirm", state: "complete", summary: "Booked." });
    await record({ phase: "finished", taskId: "t1", parentThreadId: "assistant", brief: "Book the tour", state: "complete", summary: "Booked." });
    // A worker that has no parent thread here is not a task of this agent.
    await record({ phase: "started", taskId: "t2", parentThreadId: "assistant:task:t1", brief: "nested", ...started });
    expect(authored.map(request => [request.streamId, request.event.kind])).toEqual([
      ["thread:assistant:task:t1", "task_started"], ["thread:assistant:task:t1", "turn"], ["thread:assistant:task:t1", "run_state"],
      ["thread:assistant", "turn"],
    ]);
    expect(authored[0]!.event).toMatchObject({ title: "Book the tour then confirm", parentThreadId: "assistant", startedByDeviceId: "host",
      parentTurnId: "turn-1", profileId: "assistant-coder" });
    expect(authored[1]!.event).toMatchObject({ role: "user", nodeId: "brief:t1", runId: "bot:t1", executorDeviceId: "host", text: "Book the tour then confirm" });
    expect(authored[3]!.event).toMatchObject({ taskReport: { taskId: "t1", state: "complete", summary: "Booked." } });
    // A source turn the parent thread does not hold is not recorded as the task's origin.
    await record({ phase: "started", taskId: "t3", parentThreadId: "assistant", brief: "Unrelated", ...started, userMessageId: "brief:t3", parentTurnId: "elsewhere" });
    expect(authored[4]!.event).toMatchObject({ kind: "task_started", taskId: "t3", parentTurnId: null });
    expect(authored[4]!.event).not.toHaveProperty("profileId");
  });

  it("maps assistant-companion and custom templates to named Hermes profiles while leaving default on root", async () => {
    const native = nativeStore();
    const history = await createDesktopHistoryReplication({
      invoke: async request => {
        if (request.type === "profile_templates") {
          return [{
            kind: "profile_template_put",
            template: {
              templateId: "research", displayName: "Research", description: "", instructions: "",
              protected: false, spawnDeviceIds: [], modelConfigId: "default", startingTemplate: null,
            },
          }];
        }
        return native.invoke(request);
      },
      accountId: "account-uid", hostDeviceId: "host", hostDisplayName: "Desktop", listPairedDevices: async () => [],
      routes: () => ({ connectedDevices: [] }), send: async () => undefined, committed: async () => undefined,
    });
    expect(await history.execution!.agentProfile!("assistant-companion")).toBe("assistant-companion");
    expect(await history.execution!.agentProfile!("default")).toBeUndefined();
    expect(await history.execution!.agentProfile!("research")).toBe("research");
    expect(await history.execution!.agentProfile!("unknown-thread")).toBeUndefined();
  });
});
