import {
  createHarnessId,
  DeviceEnrollmentExchange,
  harnessDescriptorSchema,
  deviceSettingsResultSchema,
  deviceRuntimeEventPayloadSchema,
  deviceRuntimeSnapshotSchema,
  deviceRuntimeSetupModelResultSchema,
  deviceRuntimeRemoveModelResultSchema,
  deviceRuntimeRetrySetupResultSchema,
  deviceRuntimeUpdateManagedResultSchema,
  harnessEventEnvelopeSchema,
  normalizeHarnessJson,
  roleExecuteResultSchema,
  type ConversationDeviceEnrollmentResult,
  type DeviceSettingsResult,
  type DeviceRuntimeEventPayload,
  type DeviceRuntimeMutation,
  type DeviceRuntimeSnapshot,
  type HarnessCommand,
  type DeviceEnrollmentTransport,
  type EnrolledComputer,
  type DeviceSigningIdentity,
  type HarnessDescriptor,
  type HarnessEventEnvelope,
  type HarnessRpcClient,
  type HarnessRpcRoute,
  type HarnessWireMessage,
  type HermesModelReference,
  type RoleExecuteResult,
} from "@assistant/core/browser";
import type { HermesModelsCommand, HermesModelsResult } from "@assistant/adapters/browser";

export interface RemoteHarnessHostTransport extends DeviceEnrollmentTransport {
  sendHarnessMessage(message: HarnessWireMessage): Promise<void>;
}

/** Adapts typed runtime events to the host's existing enrolled-peer broadcaster. */
export function createDeviceRuntimePublisher(
  hostDeviceId: string,
  authorityEpoch: string,
  broadcast: (event: Pick<HarnessEventEnvelope, "harnessId" | "authorityEpoch" | "event" | "payload">) => Promise<void>,
): (event: DeviceRuntimeEventPayload) => Promise<void> {
  return async (input) => {
    const event = deviceRuntimeEventPayloadSchema.parse(input);
    if (event.event === "device.runtimes.changed" && event.payload.deviceId !== hostDeviceId) {
      throw new Error("Runtime snapshot belongs to another device.");
    }
    await broadcast({
      ...event, payload: normalizeHarnessJson(event.payload),
      harnessId: createHarnessId(hostDeviceId, "default"), authorityEpoch,
    });
  };
}

/** Runtime traffic is live only. The signed replica carries the durable snapshot. */
export function createConnectedDeviceRuntimePublisher(options: {
  hostDeviceId: string;
  authorityEpoch(): string | undefined;
  connectedDeviceIds(): readonly string[];
  enrolledDevices(): Promise<readonly { deviceId: string; revokedAt?: string | null }[]>;
  send(message: HarnessEventEnvelope): Promise<void>;
}): (event: DeviceRuntimeEventPayload) => Promise<void> {
  let sequence = 0;
  return async event => {
    const epoch = options.authorityEpoch();
    const connected = new Set(options.connectedDeviceIds());
    if (!epoch || !connected.size) return;
    await createDeviceRuntimePublisher(options.hostDeviceId, epoch, async change => {
      const enrolled = await options.enrolledDevices();
      const now = new Date();
      const position = ++sequence;
      await Promise.allSettled(enrolled.filter(device => !device.revokedAt && connected.has(device.deviceId)
        && device.deviceId !== options.hostDeviceId).map(device => options.send(harnessEventEnvelopeSchema.parse({
          ...change, type: "event", protocolVersion: 1,
          senderDeviceId: options.hostDeviceId, targetDeviceId: device.deviceId,
          messageId: `message-${crypto.randomUUID()}`, eventId: `event-${crypto.randomUUID()}`,
          issuedAt: now.toISOString(), expiresAt: new Date(now.getTime() + 60_000).toISOString(),
          sequence: position, cursor: `runtime-${position}`,
        }))));
    })(event);
  };
}

type DeviceRuntimeListener = (event: DeviceRuntimeEventPayload) => void;
type DeviceRuntimeAction = Extract<HarnessCommand["action"], `device.runtimes.${string}`>;

/**
 * Assistant-owned controller for exact management requests to another desktop.
 * OpenRTC remains the transport/lifecycle owner and the target desktop remains
 * the only process allowed to talk to its local Hermes management API.
 */
export class RemoteHarnessHostController {
  private readonly enrollment: DeviceEnrollmentExchange;
  private readonly discovered = new Map<string, HarnessDescriptor>();
  private readonly fleetSequences = new Map<string, number>();
  private readonly pendingSettingsReads = new Map<string, Promise<DeviceSettingsResult>>();
  private readonly runtimeSubscribers = new Map<string, Set<DeviceRuntimeListener>>();

  constructor(private readonly options: {
    identity: DeviceSigningIdentity;
    transport: RemoteHarnessHostTransport;
    rpc: HarnessRpcClient;
    enrollmentTimeoutMs?: number;
  }) {
    this.enrollment = new DeviceEnrollmentExchange({ identity: options.identity, transport: options.transport,
      timeoutMs: options.enrollmentTimeoutMs });
  }

  receiveConversationResult(message: ConversationDeviceEnrollmentResult): boolean {
    return this.enrollment.receive(message);
  }

  receiveHarnessMessage(message: HarnessWireMessage): boolean {
    if (message.type === "event" && (message.event === "device.runtimes.changed" || message.event === "device.download.progress")) {
      const enrolled = this.enrollment.get(message.senderDeviceId);
      if (!enrolled || message.targetDeviceId !== this.options.identity.deviceId
        || message.authorityEpoch !== enrolled.authorityEpoch || Date.parse(message.expiresAt) <= Date.now()
        || message.harnessId !== createHarnessId(message.senderDeviceId, "default")
        || !harnessEventEnvelopeSchema.safeParse(message).success) return false;
      const event = deviceRuntimeEventPayloadSchema.parse({ event: message.event, payload: message.payload });
      for (const listener of this.runtimeSubscribers.get(message.senderDeviceId) ?? []) listener(event);
      return true;
    }
    return this.options.rpc.receive(message);
  }

  subscribeDeviceRuntimes(deviceId: string, listener: DeviceRuntimeListener): () => void {
    const listeners = this.runtimeSubscribers.get(deviceId) ?? new Set<DeviceRuntimeListener>();
    listeners.add(listener);
    this.runtimeSubscribers.set(deviceId, listeners);
    return () => {
      listeners.delete(listener);
      if (!listeners.size && this.runtimeSubscribers.get(deviceId) === listeners) this.runtimeSubscribers.delete(deviceId);
    };
  }

  applyFleetEvent(event: HarnessEventEnvelope): boolean {
    if (event.event !== "fleet.changed" && event.event !== "fleet.removed") return false;
    const enrolled = this.enrollment.get(event.senderDeviceId);
    if (!enrolled || event.targetDeviceId !== this.options.identity.deviceId
      || event.authorityEpoch !== enrolled.authorityEpoch || Date.parse(event.expiresAt) <= Date.now()
      || !event.harnessId.startsWith(`hermes:${event.senderDeviceId}:`)) return false;
    const priorSequence = this.fleetSequences.get(event.harnessId) ?? -1;
    if (event.sequence <= priorSequence) return false;
    if (event.event === "fleet.changed") {
      const descriptor = harnessDescriptorSchema.parse(event.payload);
      if (descriptor.hostDeviceId !== event.senderDeviceId || descriptor.harnessId !== event.harnessId
        || descriptor.authorityEpoch !== enrolled.authorityEpoch) return false;
      this.discovered.set(event.harnessId, descriptor);
    } else {
      this.discovered.delete(event.harnessId);
    }
    this.fleetSequences.set(event.harnessId, event.sequence);
    return true;
  }

  ensureEnrolled(hostDeviceId: string): Promise<EnrolledComputer> {
    return this.enrollment.ensure(hostDeviceId);
  }

  async discover(hostDeviceId: string): Promise<HarnessDescriptor[]> {
    const enrolled = await this.ensureEnrolled(hostDeviceId);
    const route = this.route(hostDeviceId, createHarnessId(hostDeviceId, "default"), enrolled.authorityEpoch);
    const sequencesAtRequest = new Map(this.fleetSequences);
    const result = await this.options.rpc.request(route, { action: "fleet.list" });
    if (!Array.isArray(result.payload)) throw new Error("Remote Hermes host returned an invalid fleet catalog.");
    const harnesses = result.payload.map((value) => harnessDescriptorSchema.parse(value));
    const eventReceived = (id: string) => sequencesAtRequest.get(id) !== this.fleetSequences.get(id);
    for (const [id, harness] of this.discovered) {
      if (harness.hostDeviceId === hostDeviceId && !eventReceived(id)) this.discovered.delete(id);
    }
    for (const harness of harnesses) {
      if (harness.hostDeviceId === hostDeviceId && !eventReceived(harness.harnessId)) {
        this.discovered.set(harness.harnessId, harness);
      }
    }
    return this.knownHarnesses().filter((harness) => harness.hostDeviceId === hostDeviceId);
  }

  /** One read, or a voice-engine write, of another enrolled computer. No retry loop. */
  deviceSettings(hostDeviceId: string, voiceModel?: DeviceSettingsResult["voiceModel"]): Promise<DeviceSettingsResult> {
    if (voiceModel) return this.requestDeviceSettings(hostDeviceId, voiceModel);
    const pending = this.pendingSettingsReads.get(hostDeviceId);
    if (pending) return pending;
    const reading = this.requestDeviceSettings(hostDeviceId).finally(() => this.pendingSettingsReads.delete(hostDeviceId));
    this.pendingSettingsReads.set(hostDeviceId, reading);
    return reading;
  }

  private async requestDeviceSettings(hostDeviceId: string, voiceModel?: DeviceSettingsResult["voiceModel"]): Promise<DeviceSettingsResult> {
    const route = await this.routeForHarness(hostDeviceId, createHarnessId(hostDeviceId, "default"));
    const result = await this.options.rpc.request(route, {
      action: "device.settings",
      ...(voiceModel ? { voiceModel } : {}),
    });
    return deviceSettingsResultSchema.parse(result.payload);
  }

  async readDeviceRuntimes(deviceId: string): Promise<DeviceRuntimeSnapshot> {
    return this.parseRuntimeSnapshot(deviceId, await this.requestDeviceRuntimes(deviceId, { action: "device.runtimes.read" }));
  }

  async mutateDeviceRuntimes(deviceId: string, mutation: DeviceRuntimeMutation): Promise<DeviceRuntimeSnapshot> {
    const payload = await this.requestDeviceRuntimes(deviceId, { ...mutation, action: "device.runtimes.mutate" }, mutation.selectInstallation ? 180_000 : undefined);
    return this.parseRuntimeSnapshot(deviceId, payload);
  }

  async setupDeviceModel(deviceId: string, model: string) {
    const result = deviceRuntimeSetupModelResultSchema.parse(await this.requestDeviceRuntimes(deviceId, { action: "device.runtimes.setupModel", model }));
    if (result.snapshot) this.parseRuntimeSnapshot(deviceId, result.snapshot);
    return result;
  }

  async removeDeviceModel(deviceId: string, model: string) {
    const result = deviceRuntimeRemoveModelResultSchema.parse(await this.requestDeviceRuntimes(deviceId, { action: "device.runtimes.removeModel", model }, 60_000));
    this.parseRuntimeSnapshot(deviceId, result.snapshot);
    return result;
  }

  async retryDeviceSetup(deviceId: string) {
    return deviceRuntimeRetrySetupResultSchema.parse(await this.requestDeviceRuntimes(deviceId, { action: "device.runtimes.retrySetup" }));
  }

  async updateDeviceManagedRuntimes(deviceId: string) {
    const result = deviceRuntimeUpdateManagedResultSchema.parse(await this.requestDeviceRuntimes(deviceId, { action: "device.runtimes.updateManaged" }, 180_000));
    this.parseRuntimeSnapshot(deviceId, result.snapshot);
    return result;
  }

  async manageDeviceModels(deviceId: string, command: HermesModelsCommand): Promise<HermesModelsResult> {
    const payload = await this.requestDeviceRuntimes(deviceId, { action: "device.runtimes.manageModels", command: normalizeHarnessJson(command) });
    if (!payload || typeof payload !== "object" || !("status" in payload)
      || !["ok", "busy", "unsupported", "unavailable", "conflict"].some((status) => status === payload.status)) {
      throw new Error("Remote Hermes host returned an invalid models result.");
    }
    return payload as HermesModelsResult;
  }

  private async requestDeviceRuntimes(deviceId: string, command: Record<string, unknown> & { action: DeviceRuntimeAction }, timeoutMs?: number) {
    const route = await this.routeForHarness(deviceId, createHarnessId(deviceId, "default"));
    return (await this.options.rpc.request(route, command, undefined, timeoutMs)).payload;
  }

  private parseRuntimeSnapshot(deviceId: string, payload: unknown): DeviceRuntimeSnapshot {
    const snapshot = deviceRuntimeSnapshotSchema.parse(payload);
    if (snapshot.deviceId !== deviceId) throw new Error("Remote runtime snapshot belongs to another device.");
    return snapshot;
  }

  async routeForHarness(hostDeviceId: string, harnessId: string, authorityEpoch?: string): Promise<HarnessRpcRoute> {
    const enrolled = await this.ensureEnrolled(hostDeviceId);
    const harness = this.discovered.get(harnessId);
    if (harness && harness.hostDeviceId !== hostDeviceId) {
      throw new Error("Remote Hermes harness does not belong to the selected host.");
    }
    if (authorityEpoch && authorityEpoch !== enrolled.authorityEpoch) {
      throw new Error("Remote Hermes authority changed; refresh the fleet before retrying.");
    }
    return this.route(hostDeviceId, harnessId, enrolled.authorityEpoch);
  }

  /**
   * Executes an idempotent `role.execute` turn on an enrolled remote host over
   * the OpenRTC E2EE peer channel (enrollment is the only signed exchange).
   */
  async executeRoleTurn(input: {
    hostDeviceId: string;
    profileId: string;
    prompt: string;
    modelOverride?: HermesModelReference;
    authorityEpoch?: string;
    idempotencyKey?: string;
    timeoutMs?: number;
  }): Promise<RoleExecuteResult> {
    const harnessId = createHarnessId(input.hostDeviceId, input.profileId);
    const route = await this.routeForHarness(input.hostDeviceId, harnessId, input.authorityEpoch);
    const result = await this.options.rpc.request(
      route,
      {
        action: "role.execute",
        profileId: input.profileId,
        prompt: input.prompt,
        ...(input.modelOverride ? { modelOverride: input.modelOverride } : {}),
      },
      input.idempotencyKey,
      input.timeoutMs ?? 180_000,
    );
    return roleExecuteResultSchema.parse(result.payload);
  }

  knownHarnesses(): HarnessDescriptor[] {
    return [...this.discovered.values()];
  }

  close(): void {
    this.enrollment.close();
    this.runtimeSubscribers.clear();
  }

  private route(targetDeviceId: string, harnessId: string, authorityEpoch: string): HarnessRpcRoute {
    return {
      localDeviceId: this.options.identity.deviceId,
      targetDeviceId,
      harnessId,
      authorityEpoch,
    };
  }
}
