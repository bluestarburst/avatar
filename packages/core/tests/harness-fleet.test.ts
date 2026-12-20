import { describe, expect, it } from "vitest";
import {
  ASSISTANT_HARNESS_MAX_FRAME_BYTES,
  EMPTY_HARNESS_FLEET_PROJECTION,
  InMemoryHarnessDeliveryRepository,
  HarnessRpcClient,
  assertHarnessCommandRoute,
  createHarnessCommandRejection,
  HarnessCommandRejectedError,
  HarnessRpcError,
  isOfflineTransportError,
  createHarnessId,
  decodeHarnessWireMessage,
  encodeHarnessWireMessage,
  encodeHarnessStreamFrame,
  createHarnessStreamDecoder,
  deviceModelCatalogSchema,
  deviceRuntimeRemoveModelResultSchema,
  deviceRuntimeSetupSummarySchema,
  deviceRuntimeSnapshotSchema,
  deviceRuntimeMutationSchema,
  harnessCommandEnvelopeSchema,
  harnessEditableProfileSchema,
  harnessEventEnvelopeSchema,
  harnessModelStatusSchema,
  normalizeHarnessJson,
  reduceHarnessFleetEvent,
  type HarnessAckEnvelope,
  type HarnessCommandEnvelope,
  type HarnessEventEnvelope,
  type HarnessResultEnvelope,
} from "../src/harness-fleet/index.js";
import { NativeReplicationStore, type NativeReplicaRequest } from "../src/conversation/replicated/nativeReplicationStore.js";
import rawSnapshot from "./fixtures/device-runtime-snapshot.json";

// The fixture is a whole snapshot as this build writes it. The native ingress
// check in crates/conversation-store/src/device_runtime_state.rs must accept
// the same file, so a field added here without it fails a test.
const snapshot = deviceRuntimeSnapshotSchema.parse(rawSnapshot);

const harnessId = createHarnessId("desktop-1", "personal");
const issuedAt = "2026-08-09T12:00:00.000Z";
const expiresAt = "2026-08-09T12:05:00.000Z";

describe("Runtime settings wire contract", () => {
  it("round-trips all runtime commands and rejects empty or unknown mutation fields", () => {
    const base = { commandId: "runtime-command", expectedAuthorityEpoch: "authority-1" };
    for (const input of [
      { action: "device.runtimes.read" },
      { action: "device.runtimes.mutate", keepModelReady: false },
      { action: "device.runtimes.setupModel", model: "qwen" },
      { action: "device.runtimes.removeModel", model: "qwen4:35b-a3b" },
      { action: "device.runtimes.retrySetup" },
      { action: "device.runtimes.updateManaged" },
      { action: "device.runtimes.manageModels", command: { operation: "refresh" } },
    ]) {
      const value = harnessCommandEnvelopeSchema.parse({ ...command(), command: { ...base, ...input } });
      expect(decodeHarnessWireMessage(encodeHarnessWireMessage(value))).toEqual(value);
    }
    for (const input of [{}, { keepModelReady: undefined }, { keepModelReady: true, token: "credential" }]) {
      expect(() => command({ command: { ...base, action: "device.runtimes.mutate", ...input } })).toThrow();
    }
    expect(deviceRuntimeRemoveModelResultSchema.parse({
      removed: ["avatar-qwen4-35b-a3b:0123456789ab-64k", "qwen4:35b-a3b"],
      snapshot,
    })).toMatchObject({ removed: ["avatar-qwen4-35b-a3b:0123456789ab-64k", "qwen4:35b-a3b"] });
    expect(() => deviceRuntimeRemoveModelResultSchema.parse({ removed: [], snapshot, extra: true })).toThrow();
  });

  it("validates the event payload against its kind and binds a snapshot to the sender", () => {
    const base = {
      protocolVersion: 1, type: "event", messageId: "runtime-message", eventId: "runtime-event",
      senderDeviceId: "desktop-1", targetDeviceId: "phone-1", harnessId, authorityEpoch: "authority-1",
      issuedAt, expiresAt, sequence: 1, cursor: "1",
    };
    const progress = { kind: "model", model: "qwen", phase: "downloading", status: "pulling", completed: 1, updatedAt: issuedAt };
    const changed = { ...base, event: "device.runtimes.changed", payload: { ...snapshot, activeDownload: progress } };
    expect(decodeHarnessWireMessage(encodeHarnessWireMessage(harnessEventEnvelopeSchema.parse(changed)))).toMatchObject(changed);
    expect(harnessEventEnvelopeSchema.safeParse({ ...changed, senderDeviceId: "another-host" }).success).toBe(false);
    expect(harnessEventEnvelopeSchema.safeParse({ ...changed, payload: progress }).success).toBe(false);
    expect(harnessEventEnvelopeSchema.safeParse({ ...base, event: "device.download.progress", payload: progress }).success).toBe(true);
    expect(harnessEventEnvelopeSchema.safeParse({
      ...base, event: "device.download.progress", payload: { ...progress, completed: -1 },
    }).success).toBe(false);
  });

  it("reads every device's runtime state across builds, leaving out only one that does not fit", async () => {
    const { inferenceHostingEnabled: _, ...older } = snapshot;
    const states = [
      { kind: "device_runtime_state", deviceId: "desktop-1", snapshot: older },
      { kind: "device_runtime_state", deviceId: "desktop-2", snapshot: { ...snapshot, deviceId: "desktop-2", newerField: true } },
      { kind: "device_runtime_state", deviceId: "desktop-3", snapshot: { ...snapshot, deviceId: "desktop-3", keepModelReady: "yes" } },
    ];
    const store = await NativeReplicationStore.open(async request => {
      if (request.type === "initialize") return { localDeviceId: "desktop-1", accountWorkspaceId: "account", writerId: "desktop-1", authoringBlocked: false };
      if (request.type === "device_runtime_states") return states;
      throw new Error(`unexpected ${request.type}`);
    }, "account", "Desktop");
    const read = await store.deviceRuntimeStates();
    expect(read.map(state => state.deviceId)).toEqual(["desktop-1", "desktop-2"]);
    expect(read[0]!.snapshot.inferenceHostingEnabled).toBe(false);
    expect(read[1]!.snapshot).not.toHaveProperty("newerField");
  });

  it("authors bounded durable settings and rejects credential material before invoking native authoring", async () => {
    const event = { kind: "device_runtime_state", deviceId: "desktop-1", snapshot };
    const requests: NativeReplicaRequest[] = [];
    const store = await NativeReplicationStore.open(async request => {
      requests.push(request);
      if (request.type === "initialize") return { localDeviceId: "desktop-1", accountWorkspaceId: "account", writerId: "desktop-1", authoringBlocked: false };
      if (request.type === "device_runtime_states") return [event];
      return { entry: {}, outcome: { outcome: "applied", head: null } };
    }, "account", "Desktop");
    const [record] = await store.deviceRuntimeStates();
    await store.putDeviceRuntimeState(record!.snapshot);
    expect(requests.at(-1)).toEqual({ type: "author", streamId: "profiles", event });
    const currentRequestCount = requests.length;
    const { snapshot: state } = record!;
    await expect(store.putDeviceRuntimeState({ ...state, activeDownload: null } as typeof state)).rejects.toThrow();
    await expect(store.putDeviceRuntimeState({
      ...state, engines: [{ ...state.engines[0]!, endpoint: "http://user:password@localhost:11434" }],
    })).rejects.toThrow();
    await expect(store.putDeviceRuntimeState({
      ...state, ollama: { ...state.ollama!, status: "Bearer example" },
    })).rejects.toThrow();
    await expect(store.putDeviceRuntimeState({
      ...state, installations: ["ollama", "hermes"].map(runtime => ({
        runtime: runtime as "ollama" | "hermes", dataHome: "", selected: null,
        candidates: Array.from({ length: 16 }, () => ({ ownership: "existing", executable: "界".repeat(4096) })),
      })),
    })).rejects.toThrow("too large");
    expect(requests).toHaveLength(currentRequestCount);
  });

  it("parses native setup doctor payloads with migration status, optional checkedAt, and up to 128 checks", () => {
    const makeChecks = (count: number) => Array.from({ length: count }, (_, index) => ({
      index, checkId: "config_file", label: "Config file", status: "completed",
      issues: 0, manualIssues: 0, warnings: 0, failures: 0,
    }));
    const baseSetup = {
      state: "ready" as const,
      stage: "ready",
      message: "Ready",
      model: "qwen",
      automaticModel: true,
      completedStages: ["preparing", "components", "model", "checking", "ready"],
      findings: [],
    };
    const normalSetup = deviceRuntimeSetupSummarySchema.parse({
      ...baseSetup,
      doctor: {
        version: 1,
        checkedAt: 1_791_342_400,
        configurationMigrationIncomplete: false,
        profiles: [{
          profile: "default",
          status: "healthy",
          hermesVersion: "0.23.5",
          nativeExitCode: 0,
          checks: makeChecks(128),
        }],
      },
    });
    expect(normalSetup.doctor?.configurationMigrationIncomplete).toBe(false);
    expect(normalSetup.doctor?.profiles[0]?.checks).toHaveLength(128);
    expect(deviceRuntimeSnapshotSchema.safeParse({ ...snapshot, setup: normalSetup }).success).toBe(true);

    const migrationIncomplete = deviceRuntimeSetupSummarySchema.parse({
      ...baseSetup,
      doctor: {
        version: 1,
        profiles: [],
        configurationMigrationIncomplete: true,
      },
    });
    expect(migrationIncomplete.doctor?.checkedAt).toBeUndefined();
    expect(migrationIncomplete.doctor?.configurationMigrationIncomplete).toBe(true);
    expect(deviceRuntimeSnapshotSchema.safeParse({ ...snapshot, setup: migrationIncomplete }).success).toBe(true);

    expect(deviceRuntimeSetupSummarySchema.safeParse({
      ...baseSetup,
      doctor: { version: 1, profiles: [], configurationMigrationIncomplete: false, extraField: true },
    }).success).toBe(false);
    expect(deviceRuntimeSetupSummarySchema.safeParse({
      ...baseSetup,
      doctor: {
        version: 1,
        checkedAt: 1_791_342_400,
        profiles: [{ profile: "default", status: "healthy", checks: makeChecks(129) }],
      },
    }).success).toBe(false);
  });
});

function command(overrides: Partial<HarnessCommandEnvelope> = {}): HarnessCommandEnvelope {
  return harnessCommandEnvelopeSchema.parse({
    protocolVersion: 1,
    type: "command",
    messageId: "message-1",
    senderDeviceId: "phone-1",
    targetDeviceId: "desktop-1",
    harnessId,
    authorityEpoch: "authority-1",
    issuedAt,
    expiresAt,
    command: {
      commandId: "command-1",
      action: "jobs.update",
      jobId: "job-1",
      expectedAuthorityEpoch: "authority-1",
      expectedRevision: 4,
      patch: { name: "Morning briefing" },
    },
    ...overrides,
  });
}

function ack(overrides: Partial<HarnessAckEnvelope> = {}): HarnessAckEnvelope {
  return {
    protocolVersion: 1,
    type: "ack",
    messageId: "ack-1",
    senderDeviceId: "desktop-1",
    targetDeviceId: "phone-1",
    harnessId,
    authorityEpoch: "authority-1",
    issuedAt,
    expiresAt,
    ackedMessageId: "message-1",
    commandId: "command-1",
    action: "jobs.update",
    outcome: "accepted",
    ...overrides,
  };
}

describe("assistant.harness.v1", () => {
  it("accepts a native host with no hardware-qualified recommended model", () => {
    const status = harnessModelStatusSchema.parse({
      supported: false, provider: "ollama", selectedModel: "qwen3.5:4b",
      recommendedModel: "", availableModels: [], reason: "Ollama is not ready on this host.",
    });
    expect(status.recommendedModel).toBeUndefined();
    expect(status.selectedModel).toBe("qwen3.5:4b");
    expect(status.supported).toBe(false);
    expect(status.reason).toBe("Ollama is not ready on this host.");
  });

  it("keeps deviceModelCatalogSchema backward compatible and strictly nonsecret for localRuntime", () => {
    const legacy = deviceModelCatalogSchema.parse({
      version: 1,
      deviceId: "desktop-old",
      connections: [],
    });
    expect(legacy.localRuntime).toBeUndefined();

    const projected = deviceModelCatalogSchema.parse({
      version: 1,
      deviceId: "desktop-new",
      connections: [],
      localRuntime: {
        supported: true,
        running: true,
        mode: "auto",
        autoStatus: "ready",
        backend: "cuda",
        engineTag: "b12600",
        activeModelId: "qwen3.5-4b-q8",
        accelerator: "NVIDIA GeForce RTX 4090",
        memoryKind: "dedicated",
        totalRamBytes: 64 * 1024 ** 3,
        availableRamBytes: 42 * 1024 ** 3,
        totalVramBytes: 24 * 1024 ** 3,
        recheckRecommended: false,
        reason: "Recommended Qwen3.5 4B (cuda) for this windows/x64 host.",
      },
    });
    expect(projected.localRuntime?.autoStatus).toBe("ready");
    expect(projected.localRuntime?.backend).toBe("cuda");

    expect(() => deviceModelCatalogSchema.parse({
      version: 1,
      deviceId: "desktop-bad",
      connections: [],
      localRuntime: {
        supported: true,
        running: true,
        mode: "auto",
        autoStatus: "ready",
        apiKey: "secret",
      },
    })).toThrow();
    expect(() => deviceModelCatalogSchema.parse({
      version: 1,
      deviceId: "desktop-bad-2",
      connections: [],
      localRuntime: {
        supported: true,
        running: false,
        mode: "auto",
        autoStatus: "ready",
        binaryPath: "/Users/me/.hermes/bin/llama-server",
      },
    })).toThrow();
    expect(() => deviceModelCatalogSchema.parse({
      version: 1,
      deviceId: "desktop-bad-3",
      connections: [],
      localRuntime: {
        supported: true,
        running: false,
        mode: "auto",
        autoStatus: "ready",
        totalRamBytes: -1,
      },
    })).toThrow();
  });

  it("round-trips a bounded versioned command", () => {
    const value = command();
    expect(decodeHarnessWireMessage(encodeHarnessWireMessage(value))).toEqual(value);
  });

  it("normalizes explicit optional undefined fields before strict event projection", () => {
    const payload = normalizeHarnessJson({
      migrationId: "migration-1",
      state: "committed",
      failureCode: undefined,
      sourceJob: { jobId: "job-1", nextRunAt: undefined },
    });
    expect(payload).toEqual({
      migrationId: "migration-1",
      state: "committed",
      sourceJob: { jobId: "job-1" },
    });
    expect(() => harnessEventEnvelopeSchema.parse({
      protocolVersion: 1,
      type: "event",
      messageId: "migration-message",
      eventId: "migration-event",
      senderDeviceId: "desktop-1",
      targetDeviceId: "phone-1",
      harnessId,
      authorityEpoch: "authority-1",
      issuedAt,
      expiresAt,
      event: "job.migration.changed",
      sequence: 1,
      cursor: "cursor-1",
      payload,
    })).not.toThrow();
  });

  it("binds host-to-host RPC results to the exact target, authority, harness, and action", async () => {
    let sent!: HarnessCommandEnvelope;
    const client = new HarnessRpcClient({
      send: async (message) => { sent = message; },
      now: () => new Date(issuedAt),
      id: (() => { let value = 0; return () => String(++value); })(),
      timeoutMs: 5_000,
    });
    const completion = client.request({
      localDeviceId: "desktop-1",
      targetDeviceId: "desktop-2",
      harnessId: createHarnessId("desktop-2", "automation"),
      authorityEpoch: "authority-2",
    }, { action: "jobs.get", jobId: "job-1" }, "migration-get-1");
    expect(client.receive({
      protocolVersion: 1,
      type: "result",
      messageId: "wrong-result",
      commandId: "migration-get-1",
      senderDeviceId: "desktop-3",
      targetDeviceId: "desktop-1",
      harnessId: sent.harnessId,
      authorityEpoch: sent.authorityEpoch,
      issuedAt,
      expiresAt,
      action: "jobs.get",
      status: "completed",
      payload: {},
    })).toBe(true);
    await expect(completion).rejects.toThrow("exact route");
  });

  it("reuses an explicit operation id and rejects non-terminal remote results", async () => {
    let sent!: HarnessCommandEnvelope;
    const client = new HarnessRpcClient({
      send: async (message) => { sent = message; },
      now: () => new Date(issuedAt),
      id: () => "rpc-id",
      timeoutMs: 5_000,
    });
    const completion = client.request({
      localDeviceId: "desktop-1",
      targetDeviceId: "desktop-2",
      harnessId: createHarnessId("desktop-2", "automation"),
      authorityEpoch: "authority-2",
    }, {
      action: "jobs.create",
      draftId: "migration-1",
      name: "Moved job",
      prompt: "Run the moved job",
      schedule: { kind: "cron", expression: "0 8 * * *" },
      enabled: false,
    }, "migration-prepare-1");
    expect(sent.command.commandId).toBe("migration-prepare-1");
    client.receive({
      protocolVersion: 1,
      type: "result",
      messageId: "error-result",
      commandId: "migration-prepare-1",
      senderDeviceId: "desktop-2",
      targetDeviceId: "desktop-1",
      harnessId: sent.harnessId,
      authorityEpoch: sent.authorityEpoch,
      issuedAt,
      expiresAt,
      action: "jobs.create",
      status: "conflict",
      error: { code: "stale_revision", message: "Target changed." },
    });
    await expect(completion).rejects.toThrow("Target changed");
  });

  it("decodes partial and adjacent stream frames without crossing message boundaries", () => {
    const received: HarnessCommandEnvelope[] = [];
    const decoder = createHarnessStreamDecoder((message) => received.push(message as HarnessCommandEnvelope));
    const first = encodeHarnessStreamFrame(command());
    const second = encodeHarnessStreamFrame(command({ messageId: "message-2" }));
    decoder(first.slice(0, 3));
    expect(received).toEqual([]);
    const tail = new Uint8Array(first.byteLength - 3 + second.byteLength);
    tail.set(first.slice(3));
    tail.set(second, first.byteLength - 3);
    decoder(tail);
    expect(received.map((message) => message.messageId)).toEqual(["message-1", "message-2"]);
  });

  it("rejects unknown versions, fields, mismatched authority, empty patches, and oversized frames", () => {
    const value = command();
    expect(() => harnessCommandEnvelopeSchema.parse({ ...value, protocolVersion: 2 })).toThrow();
    expect(() => harnessCommandEnvelopeSchema.parse({ ...value, unexpected: true })).toThrow();
    expect(() => harnessCommandEnvelopeSchema.parse({
      ...value,
      command: { ...value.command, expectedAuthorityEpoch: "authority-2" },
    })).toThrow("Command authority must match");
    expect(() => harnessCommandEnvelopeSchema.parse({
      ...value,
      command: { ...value.command, action: "jobs.update", patch: {} },
    })).toThrow("cannot be empty");
    expect(() => decodeHarnessWireMessage(new Uint8Array(ASSISTANT_HARNESS_MAX_FRAME_BYTES + 1))).toThrow("size limit");
    expect(() => harnessCommandEnvelopeSchema.parse({
      ...value,
      command: {
        commandId: "migration-command",
        action: "jobs.migrate",
        expectedAuthorityEpoch: "authority-1",
        expectedRevision: 4,
        migrationId: "migration-1",
        jobId: "job-1",
        targetHarnessId: harnessId,
        targetHostDeviceId: "desktop-1",
        targetProfileId: "personal",
        targetAuthorityEpoch: "authority-1",
      },
    })).toThrow("different target harness");
  });

  it("rejects wrong target, stale authority, revoked sender, and expiry before execution", () => {
    const expected = {
      receiverDeviceId: "desktop-1",
      harnessId,
      authorityEpoch: "authority-1",
      now: new Date("2026-08-09T12:01:00.000Z"),
    };
    expect(() => assertHarnessCommandRoute(command(), expected)).not.toThrow();
    expect(() => assertHarnessCommandRoute(command({ targetDeviceId: "desktop-2" }), expected)).toThrow("wrong target device");
    expect(() => assertHarnessCommandRoute(command({ harnessId: "hermes:desktop-1:work" }), expected)).toThrow("wrong target harness");
    expect(() => assertHarnessCommandRoute(command({
      authorityEpoch: "authority-2",
      command: { ...command().command, expectedAuthorityEpoch: "authority-2" },
    }), expected)).toThrow("stale authority");
    expect(() => assertHarnessCommandRoute(command(), { ...expected, revokedSenderIds: new Set(["phone-1"]) })).toThrow("revoked");
    expect(() => assertHarnessCommandRoute(command(), { ...expected, now: new Date(expiresAt) })).toThrow("expired");
  });

  it("answers refused commands so the controller fails fast with the host's reason", async () => {
    const sent: HarnessCommandEnvelope[] = [];
    const client = new HarnessRpcClient({
      send: async (message) => { sent.push(message); },
      now: () => new Date(issuedAt),
      id: (() => { let value = 0; return () => String(++value); })(),
      timeoutMs: 60_000,
    });
    const route = {
      localDeviceId: "desktop-1",
      targetDeviceId: "desktop-2",
      harnessId: createHarnessId("desktop-2", "default"),
      authorityEpoch: "authority-old",
    };
    const host = { hostDeviceId: "desktop-2", now: new Date(issuedAt) };

    const stale = client.request(route, { action: "model.catalog" }, "catalog-1");
    let refusal: unknown;
    try {
      assertHarnessCommandRoute(sent[0]!, {
        receiverDeviceId: "desktop-2",
        harnessId: route.harnessId,
        authorityEpoch: "authority-new",
        now: new Date(issuedAt),
      });
    } catch (error) { refusal = error; }
    expect(client.receive(createHarnessCommandRejection(sent[0]!, { ...host, error: refusal }))).toBe(true);
    const staleError = await stale.catch((error: unknown) => error);
    expect(staleError).toBeInstanceOf(HarnessRpcError);
    expect((staleError as HarnessRpcError).message).toContain("stale authority epoch");
    expect((staleError as HarnessRpcError).result).toMatchObject({ status: "rejected", error: { code: "stale_authority_epoch" } });
    expect(isOfflineTransportError(staleError)).toBe(false);

    const starting = client.request(route, { action: "model.catalog" }, "catalog-2");
    expect(client.receive(createHarnessCommandRejection(sent[1]!, {
      ...host,
      error: new HarnessCommandRejectedError("host_not_ready", "error", "Hermes on this computer is unavailable until Assistant setup finishes."),
    }))).toBe(true);
    const startingError = await starting.catch((error: unknown) => error);
    expect((startingError as HarnessRpcError).result).toMatchObject({ status: "error", error: { code: "host_not_ready" } });
    expect(isOfflineTransportError(startingError)).toBe(true);

    const failing = client.request(route, { action: "model.catalog" }, "catalog-3");
    expect(client.receive(createHarnessCommandRejection(sent[2]!, { ...host, error: new Error("Hermes catalog read failed.") }))).toBe(true);
    await expect(failing).rejects.toThrow("Hermes catalog read failed.");
  });

  it("removes durable commands only for receiver/action-bound acknowledgements", async () => {
    const repository = new InMemoryHarnessDeliveryRepository();
    await repository.enqueue(command());
    await repository.enqueue(command());
    expect(await repository.pending()).toHaveLength(1);
    expect(await repository.acknowledge(ack({ action: "jobs.delete" }))).toBe(false);
    expect(await repository.acknowledge(ack({ senderDeviceId: "desktop-2" }))).toBe(false);
    expect(await repository.pending()).toHaveLength(1);
    expect(await repository.acknowledge(ack())).toBe(true);
    expect(await repository.pending()).toHaveLength(0);
  });

  it("dead-letters expired commands and replays durable events after a cursor", async () => {
    const repository = new InMemoryHarnessDeliveryRepository();
    await repository.enqueue(command());
    expect(await repository.discard("message-1", "expired", expiresAt)).toBe(true);
    expect(await repository.pending()).toEqual([]);
    const first = await repository.nextEventPosition();
    const second = await repository.nextEventPosition();
    const event = (position: typeof first, targetDeviceId: string): HarnessEventEnvelope => ({
      protocolVersion: 1,
      type: "event",
      messageId: `message-${position.sequence}`,
      eventId: `event-${position.sequence}`,
      senderDeviceId: "desktop-1",
      targetDeviceId,
      harnessId,
      authorityEpoch: "authority-1",
      issuedAt,
      expiresAt,
      event: "job.deleted",
      sequence: position.sequence,
      cursor: position.cursor,
      jobId: "job-1",
    });
    await repository.appendEvent(event(first, "phone-1"));
    await repository.appendEvent(event(second, "phone-1"));
    await repository.appendEvent({ ...event(await repository.nextEventPosition(), "phone-2"), eventId: "event-phone-2" });
    expect((await repository.eventsAfter("phone-1", first.cursor)).map((value) => value.cursor)).toEqual([second.cursor]);
  });

  it("deduplicates canonical command results", async () => {
    const repository = new InMemoryHarnessDeliveryRepository();
    const result: HarnessResultEnvelope = {
      protocolVersion: 1,
      type: "result",
      messageId: "result-1",
      senderDeviceId: "desktop-1",
      targetDeviceId: "phone-1",
      harnessId,
      authorityEpoch: "authority-1",
      issuedAt,
      expiresAt,
      commandId: "command-1",
      status: "completed",
      canonicalRevision: 5,
    };
    expect(await repository.recordResult(result)).toBe("stored");
    expect(await repository.recordResult({ ...result, messageId: "result-duplicate" })).toBe("duplicate");
    expect(await repository.result("command-1")).toEqual(result);
  });

  it("converges reordered and duplicate job/run events by canonical revision and sequence", () => {
    const base = {
      protocolVersion: 1 as const,
      type: "event" as const,
      senderDeviceId: "desktop-1",
      targetDeviceId: "phone-1",
      harnessId,
      authorityEpoch: "authority-1",
      issuedAt,
      expiresAt,
    };
    const jobEvent = (revision: number, messageId: string): HarnessEventEnvelope => ({
      ...base,
      messageId,
      eventId: messageId,
      event: "job.changed",
      sequence: revision,
      cursor: `cursor-${revision}`,
      jobId: "job-1",
      payload: {
        jobId: "job-1",
        harnessId,
        name: `Revision ${revision}`,
        prompt: "Summarize today's tasks",
        schedule: { kind: "cron", expression: "0 8 * * *", timezone: "America/Chicago" },
        enabled: true,
        revision,
        createdAt: issuedAt,
        updatedAt: issuedAt,
      },
    });
    let state = reduceHarnessFleetEvent(EMPTY_HARNESS_FLEET_PROJECTION, jobEvent(5, "event-5"));
    state = reduceHarnessFleetEvent(state, jobEvent(4, "event-4"));
    expect(state.jobs["job-1"]?.revision).toBe(5);

    const run = (sequence: number, event: "run.started" | "run.progress" | "run.completed"): HarnessEventEnvelope => ({
      ...base,
      messageId: `run-message-${sequence}`,
      eventId: `run-event-${sequence}`,
      event,
      sequence,
      cursor: `run-cursor-${sequence}`,
      jobId: "job-1",
      runId: "run-1",
    });
    state = reduceHarnessFleetEvent(state, run(2, "run.completed"));
    state = reduceHarnessFleetEvent(state, run(1, "run.progress"));
    expect(state.runs["run-1"]).toMatchObject({ status: "completed", sequence: 2 });
    state = reduceHarnessFleetEvent(state, { ...jobEvent(6, "event-6"), event: "job.deleted", payload: undefined });
    expect(state.jobs["job-1"]).toBeUndefined();

    const migration = {
      migrationId: "migration-1",
      sourceHarnessId: harnessId,
      sourceProfileId: "personal",
      sourceJobId: "job-1",
      targetHarnessId: createHarnessId("desktop-2", "personal"),
      targetHostDeviceId: "desktop-2",
      targetProfileId: "personal",
      targetAuthorityEpoch: "authority-2",
      state: "source_paused" as const,
      revision: 2,
      sourceJob: jobEvent(5, "source-job").payload,
      pausedSourceRevision: 6,
      createdAt: issuedAt,
      updatedAt: issuedAt,
    };
    state = reduceHarnessFleetEvent(state, {
      ...base,
      messageId: "migration-message-2",
      eventId: "migration-event-2",
      event: "job.migration.changed",
      sequence: 20,
      cursor: "cursor-20",
      payload: migration,
    });
    state = reduceHarnessFleetEvent(state, {
      ...base,
      messageId: "migration-message-1",
      eventId: "migration-event-1",
      event: "job.migration.changed",
      sequence: 21,
      cursor: "cursor-21",
      payload: { ...migration, revision: 1, state: "requested" },
    });
    expect(state.migrations["migration-1"]?.state).toBe("source_paused");
  });
});

describe("profile management protocol", () => {
  it("accepts the sign-in health Hermes attaches to a profile", () => {
    const profile = {
      profileId: "default", displayName: "General", description: "", protected: true, gatewayRunning: false,
      revision: `sha256:${"a".repeat(64)}`, instructions: "", provider: "nous",
    };
    expect(harnessEditableProfileSchema.parse({ ...profile, providerHealth: "expired" }).providerHealth).toBe("expired");
    expect(harnessEditableProfileSchema.parse(profile).providerHealth).toBeUndefined();
    expect(() => harnessEditableProfileSchema.parse({ ...profile, providerHealth: "bogus" })).toThrow();
  });

  it("requires a native revision for profile updates and deletes", () => {
    const base = { commandId: "profile-command", expectedAuthorityEpoch: "authority-1", profileId: "personal" };
    const expectedProfileRevision = `sha256:${"a".repeat(64)}`;
    for (const input of [
      { ...base, action: "profile.update", patch: { displayName: "Research profile" } },
      { ...base, action: "profile.delete", confirmation: "personal" },
    ]) {
      expect(() => command({ command: input as HarnessCommandEnvelope["command"] })).toThrow();
      const updated = command({ command: { ...input, expectedProfileRevision } as HarnessCommandEnvelope["command"] });
      expect(decodeHarnessWireMessage(encodeHarnessWireMessage(updated))).toEqual(updated);
    }
  });

  it("does not resurrect a profile when an older roster event arrives after deletion", () => {
    const descriptor = {
      harnessId, profileId: "personal", hostDeviceId: "desktop-1", authorityEpoch: "authority-1",
      displayName: "Research", status: "stopped", features: ["chat"], description: "Research tasks",
      protected: false, provider: "ollama", selectedModel: "qwen3.5:4b", availableModels: ["qwen3.5:4b"],
      revision: 4, updatedAt: issuedAt,
    };
    const change = harnessEventEnvelopeSchema.parse({
      protocolVersion: 1, type: "event", eventId: "profile-change", messageId: "profile-change-message",
      senderDeviceId: "desktop-1", targetDeviceId: "phone-1", harnessId, authorityEpoch: "authority-1",
      issuedAt, expiresAt, event: "fleet.changed", sequence: 4, cursor: "4", payload: descriptor,
    });
    const remove = harnessEventEnvelopeSchema.parse({
      ...change, event: "fleet.removed", eventId: "profile-remove", sequence: 5, cursor: "5", payload: undefined,
    });
    const projected = reduceHarnessFleetEvent(EMPTY_HARNESS_FLEET_PROJECTION, change);
    expect(projected.harnesses[harnessId]).toEqual(expect.objectContaining(descriptor));
    const removed = reduceHarnessFleetEvent(projected, remove);
    expect(reduceHarnessFleetEvent(removed, change).harnesses[harnessId]).toBeUndefined();
  });

  it("accepts optional hardware.arch on synced device runtime snapshots and rejects oversized or credential values", () => {
    const base = {
      deviceId: "desktop-1",
      updatedAt: issuedAt,
      engines: [],
      installedModels: [],
      hardware: {
        ramBytes: 64 * 1024 ** 3,
        vramBytes: 24 * 1024 ** 3,
        gpu: "NVIDIA GeForce RTX 4090",
        memoryKind: "dedicated" as const,
      },
      voiceModel: "omnivoice" as const,
      ollama: null,
      keepModelReady: false,
      inferenceHostingEnabled: false,
      installations: [],
      backgroundService: null,
      setup: null,
      canManageRuntimes: true,
    };
    expect(deviceRuntimeSnapshotSchema.parse(base).hardware.arch).toBeUndefined();
    expect(deviceRuntimeSnapshotSchema.parse({
      ...base,
      hardware: { ...base.hardware, arch: "x86_64" },
    }).hardware.arch).toBe("x86_64");
    expect(() => deviceRuntimeSnapshotSchema.parse({
      ...base,
      hardware: { ...base.hardware, arch: "a".repeat(33) },
    })).toThrow();
    expect(() => deviceRuntimeSnapshotSchema.parse({
      ...base,
      hardware: { ...base.hardware, arch: "sk-1234567890abcdef1234" },
    })).toThrow();
  });

  it("carries an optional host GPU memory cap between 25% and 95%", () => {
    expect(deviceRuntimeSnapshotSchema.parse(snapshot).maxVramPercent).toBeUndefined();
    expect(deviceRuntimeSnapshotSchema.parse({ ...snapshot, maxVramPercent: 60 }).maxVramPercent).toBe(60);
    for (const invalid of [24, 96, 100, 75.5]) {
      expect(deviceRuntimeSnapshotSchema.safeParse({ ...snapshot, maxVramPercent: invalid }).success).toBe(false);
      expect(deviceRuntimeMutationSchema.safeParse({ maxVramPercent: invalid }).success).toBe(false);
    }
    expect(deviceRuntimeMutationSchema.parse({ maxVramPercent: 85 })).toEqual({ maxVramPercent: 85 });
  });
});
