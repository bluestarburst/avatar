import {
  assertHarnessCommandRoute,
  createHarnessCommandRejection,
  HarnessCommandRejectedError,
  harnessAckEnvelopeSchema,
  harnessEditableProfileSchema,
  harnessResultEnvelopeSchema,
  normalizeHarnessJson,
  deviceSettingsResultSchema,
  deviceRuntimeSnapshotSchema,
  deviceRuntimeMutationSchema,
  deviceRuntimeSetupModelResultSchema,
  deviceRuntimeRemoveModelResultSchema,
  deviceRuntimeRetrySetupResultSchema,
  deviceRuntimeUpdateManagedResultSchema,
  type DeviceRuntimeMutation,
  type DeviceRuntimeSnapshot,
  type DeviceRuntimeSetupModelResult,
  type DeviceRuntimeRemoveModelResult,
  type DeviceRuntimeRetrySetupResult,
  type DeviceRuntimeUpdateManagedResult,
  roleExecuteResultSchema,
  type HarnessAckEnvelope,
  type HarnessCommandEnvelope,
  type HarnessResultEnvelope,
  type HarnessDeliveryRepository,
} from "@assistant/core/harness-fleet";
import { HermesProfileRevisionConflictError, HermesRevisionConflictError, type HermesManagementAdapter, type HermesModelsCommand, type HermesModelsResult, type HermesProfileControl } from "./managementAdapter.js";
import type { HermesJobMigrationCoordinator } from "./jobMigrationCoordinator.js";

export interface DeviceRuntimesHandler {
  read(): Promise<DeviceRuntimeSnapshot>;
  mutate(mutation: DeviceRuntimeMutation): Promise<DeviceRuntimeSnapshot>;
  /** Validate and start setup, then resolve without waiting for the download. */
  setupModel(model: string): Promise<DeviceRuntimeSetupModelResult>;
  removeModel(model: string): Promise<DeviceRuntimeRemoveModelResult>;
  retrySetup(): Promise<DeviceRuntimeRetrySetupResult>;
  updateManaged(): Promise<DeviceRuntimeUpdateManagedResult>;
  manageModels(command: HermesModelsCommand): Promise<HermesModelsResult>;
}

export interface HermesHarnessCommandExecutorOptions {
  management: HermesManagementAdapter;
  hostDeviceId: string;
  harnessId: string;
  profileId: string;
  authorityEpoch: string;
  revokedSenderIds?: ReadonlySet<string>;
  authorizeSender?: (deviceId: string) => boolean | Promise<boolean>;
  receipts?: Pick<HarnessDeliveryRepository, "result" | "recordResult">
    & Partial<Pick<HarnessDeliveryRepository, "claimExecution">>;
  migrationCoordinator?: Pick<HermesJobMigrationCoordinator, "migrate">;
  profileControl?: HermesProfileControl;
  listHarnesses?: (requestingDeviceId: string) => Promise<unknown[]>;
  /** Reads this computer's engines, models, hardware, and voice. A voice model writes that choice first. */
  deviceSettings?: (voiceModel?: "pocket" | "omnivoice") => Promise<unknown>;
  deviceRuntimes?: DeviceRuntimesHandler;
  now?: () => Date;
  id?: () => string;
}

export interface HermesHarnessCommandOutcome {
  ack: HarnessAckEnvelope;
  result: HarnessResultEnvelope;
  duplicate: boolean;
}

/**
 * Answers a command the host could not hand to an executor (for example while
 * its Hermes profiles are still being read). Not recorded as a receipt, so the
 * controller may send the same command again once the host is ready.
 */
export function harnessHostUnavailableOutcome(
  envelope: HarnessCommandEnvelope,
  options: { hostDeviceId: string; authorityEpoch: string; message?: string; now?: Date; id?: () => string },
): Pick<HermesHarnessCommandOutcome, "ack" | "result"> {
  const now = options.now ?? new Date();
  const id = options.id ?? (() => crypto.randomUUID());
  // The result is the shared typed refusal; the ack lets the sender's delivery
  // queue settle without treating the command as executed.
  const result = createHarnessCommandRejection(envelope, {
    hostDeviceId: options.hostDeviceId,
    now,
    error: new HarnessCommandRejectedError("host_unavailable", "error",
      options.message ?? "Hermes on this host is not ready yet. Try again in a moment."),
  });
  return {
    ack: harnessAckEnvelopeSchema.parse({
      protocolVersion: 1,
      type: "ack",
      messageId: id(),
      senderDeviceId: options.hostDeviceId,
      targetDeviceId: envelope.senderDeviceId,
      harnessId: envelope.harnessId,
      authorityEpoch: options.authorityEpoch,
      issuedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + 5 * 60_000).toISOString(),
      commandId: envelope.command.commandId,
      action: envelope.command.action,
      ackedMessageId: envelope.messageId,
      outcome: "rejected",
    }),
    result: harnessResultEnvelopeSchema.parse({ ...result, messageId: id(), authorityEpoch: options.authorityEpoch }),
  };
}

export class HermesHarnessCommandExecutor {
  private readonly completed = new Map<string, HermesHarnessCommandOutcome>();
  private mutationLane: Promise<void> = Promise.resolve();
  private readonly now: () => Date;
  private readonly id: () => string;

  constructor(private readonly options: HermesHarnessCommandExecutorOptions) {
    this.now = options.now ?? (() => new Date());
    this.id = options.id ?? (() => crypto.randomUUID());
  }

  async execute(envelope: HarnessCommandEnvelope): Promise<HermesHarnessCommandOutcome> {
    if (this.options.authorizeSender && !await this.options.authorizeSender(envelope.senderDeviceId)) {
      throw new HarnessCommandRejectedError("unauthorized_sender", "rejected", "Harness command sender is not an authorized controller.");
    }
    // Every other route check still throws. A stale epoch alone is answered,
    // so an authorized controller can learn the current epoch instead of
    // timing out on a silently dropped command.
    assertHarnessCommandRoute(envelope, {
      receiverDeviceId: this.options.hostDeviceId,
      harnessId: this.options.harnessId,
      authorityEpoch: envelope.authorityEpoch,
      revokedSenderIds: this.options.revokedSenderIds,
      now: this.now(),
    });
    if (envelope.authorityEpoch !== this.options.authorityEpoch) return this.staleAuthorityOutcome(envelope);
    const prior = this.completed.get(envelope.command.commandId);
    if (prior) return this.duplicateOutcome(envelope, prior.result);
    const durablePrior = await this.options.receipts?.result(envelope.command.commandId);
    if (durablePrior) return this.duplicateOutcome(envelope, durablePrior);
    return this.serialize(async () => {
      const raced = this.completed.get(envelope.command.commandId);
      if (raced) return this.duplicateOutcome(envelope, raced.result);
      const durableRace = await this.options.receipts?.result(envelope.command.commandId);
      if (durableRace) return this.duplicateOutcome(envelope, durableRace);
      const outcome = await this.executeOnce(envelope);
      this.completed.set(envelope.command.commandId, structuredClone(outcome));
      await this.options.receipts?.recordResult(outcome.result);
      return outcome;
    });
  }

  /** Not executed and not recorded: the controller may resend under the epoch it carries. */
  private staleAuthorityOutcome(envelope: HarnessCommandEnvelope): HermesHarnessCommandOutcome {
    const now = this.now();
    const base = {
      protocolVersion: 1 as const,
      senderDeviceId: this.options.hostDeviceId,
      targetDeviceId: envelope.senderDeviceId,
      harnessId: this.options.harnessId,
      authorityEpoch: this.options.authorityEpoch,
      issuedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + 5 * 60_000).toISOString(),
      commandId: envelope.command.commandId,
      action: envelope.command.action,
    };
    const ack = harnessAckEnvelopeSchema.parse({ ...base, type: "ack", messageId: this.id(), ackedMessageId: envelope.messageId, outcome: "rejected" });
    const result = harnessResultEnvelopeSchema.parse({
      ...base,
      type: "result",
      messageId: this.id(),
      status: "rejected",
      error: { code: "stale_authority", message: "Harness command has a stale authority epoch." },
    });
    return { ack, result, duplicate: false };
  }

  private duplicateOutcome(envelope: HarnessCommandEnvelope, result: HarnessResultEnvelope): HermesHarnessCommandOutcome {
    if (result.targetDeviceId !== envelope.senderDeviceId || result.senderDeviceId !== envelope.targetDeviceId
      || result.harnessId !== envelope.harnessId || result.authorityEpoch !== envelope.authorityEpoch
      || result.action !== envelope.command.action) throw new Error("Harness command ID belongs to another request.");
    const now = this.now();
    const ack = harnessAckEnvelopeSchema.parse({
      protocolVersion: 1,
      type: "ack",
      messageId: this.id(),
      senderDeviceId: this.options.hostDeviceId,
      targetDeviceId: envelope.senderDeviceId,
      harnessId: this.options.harnessId,
      authorityEpoch: this.options.authorityEpoch,
      issuedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + 5 * 60_000).toISOString(),
      ackedMessageId: envelope.messageId,
      commandId: envelope.command.commandId,
      action: envelope.command.action,
      outcome: "duplicate",
    });
    return { ack, result: structuredClone(result), duplicate: true };
  }

  private async executeOnce(envelope: HarnessCommandEnvelope): Promise<HermesHarnessCommandOutcome> {
    const now = this.now().toISOString();
    const base = {
      protocolVersion: 1 as const,
      senderDeviceId: this.options.hostDeviceId,
      targetDeviceId: envelope.senderDeviceId,
      harnessId: this.options.harnessId,
      authorityEpoch: this.options.authorityEpoch,
      issuedAt: now,
      expiresAt: new Date(this.now().getTime() + 5 * 60_000).toISOString(),
    };
    const ack = harnessAckEnvelopeSchema.parse({
      ...base,
      type: "ack",
      messageId: this.id(),
      ackedMessageId: envelope.messageId,
      commandId: envelope.command.commandId,
      action: envelope.command.action,
      outcome: "accepted",
    });
    try {
      // Hermes does not implement Idempotency-Key for cron creation/run. Never
      // replay an unconfirmed external effect after a process/response failure.
      const command = envelope.command;
      if (command.action === "jobs.create" || command.action === "jobs.run" || command.action === "role.execute") {
        const claim = this.options.receipts?.claimExecution;
        if (!claim) throw new Error("Durable execution storage is required for this Hermes action.");
        const key = JSON.stringify([this.options.hostDeviceId, this.options.harnessId,
          command.action === "role.execute" ? command.profileId : this.options.profileId,
          command.action,
          command.action === "jobs.create" ? command.draftId : command.commandId]);
        if (!await claim.call(this.options.receipts, key)) {
          throw new HermesExecutionUncertainError();
        }
      }
      const payload = await this.dispatch(envelope);
      const canonicalRevision = canonicalRevisionFrom(payload);
      const result = harnessResultEnvelopeSchema.parse({
        ...base,
        type: "result",
        messageId: this.id(),
        commandId: envelope.command.commandId,
        action: envelope.command.action,
        status: "completed",
        canonicalRevision,
        payload: normalizeHarnessJson(payload),
      });
      return { ack, result, duplicate: false };
    } catch (error) {
      const conflict = error instanceof HermesRevisionConflictError || error instanceof HermesProfileRevisionConflictError;
      const result = harnessResultEnvelopeSchema.parse({
        ...base,
        type: "result",
        messageId: this.id(),
        commandId: envelope.command.commandId,
        action: envelope.command.action,
        status: conflict ? "conflict" : "error",
        canonicalRevision: error instanceof HermesRevisionConflictError ? error.canonicalRevision : undefined,
        error: {
          code: conflict ? "stale_revision" : error instanceof HermesExecutionUncertainError
            ? "hermes_execution_uncertain" : "hermes_management_error",
          message: error instanceof Error ? error.message : String(error),
        },
      });
      return { ack, result, duplicate: false };
    }
  }

  private async dispatch(envelope: HarnessCommandEnvelope): Promise<unknown> {
    const command = envelope.command;
    switch (command.action) {
      case "fleet.list": return this.options.listHarnesses
        ? this.options.listHarnesses(envelope.senderDeviceId)
        : this.options.management.harnesses(this.options.hostDeviceId, this.options.authorityEpoch);
      case "profile.read":
        this.requireProfile(command.profileId);
        return this.readProfile(command.profileId);
      case "profile.create": {
        if (!this.options.profileControl) return this.options.management.createProfile(command.profileId, command.displayName);
        if (command.displayName.length > 128) throw new Error("Hermes profile names are limited to 128 characters.");
        const created = harnessEditableProfileSchema.parse((await this.controlProfile({
          operation: "profile_create",
          profileId: command.profileId,
          sourceProfileId: command.sourceProfileId,
          template: command.template,
        })).profile);
        if (created.displayName === command.displayName) return created;
        return this.saveProfile(created, { displayName: command.displayName });
      }
      case "profile.update": {
        this.requireProfile(command.profileId);
        const profile = await this.readProfile(command.profileId, command.expectedProfileRevision);
        return this.saveProfile(profile, command.patch);
      }
      case "profile.delete": {
        this.requireMutableProfile(command.profileId);
        if (command.confirmation !== command.profileId) throw new Error("Confirm removal with the exact profile ID.");
        const profile = await this.readProfile(command.profileId, command.expectedProfileRevision);
        if (profile.protected) throw new Error("This Hermes profile is protected.");
        await this.mutateProfile({
          operation: "profile_delete",
          profileId: command.profileId,
          confirmation: command.confirmation,
          expectedRevision: command.expectedProfileRevision,
        });
        return { deleted: true, profileId: command.profileId };
      }
      case "profile.start": return this.options.management.startProfile(command.profileId);
      case "profile.stop": return this.options.management.stopProfile(command.profileId);
      case "jobs.list": return this.options.management.listJobs(this.options.profileId);
      case "jobs.get": return this.options.management.getJob(this.options.profileId, command.jobId);
      case "jobs.create": return this.options.management.createJob(this.options.profileId, {
        name: command.name,
        prompt: command.prompt,
        schedule: command.schedule.expression,
        timezone: command.schedule.timezone,
        enabled: command.enabled,
        idempotencyKey: command.draftId,
      });
      case "jobs.update": return this.options.management.updateJob(
        this.options.profileId,
        command.jobId,
        requiredRevision(command.expectedRevision),
        {
          name: command.patch.name,
          prompt: command.patch.prompt,
          schedule: command.patch.schedule?.expression,
          timezone: command.patch.schedule?.timezone,
          enabled: command.patch.enabled,
        },
      );
      case "jobs.delete":
        await this.options.management.deleteJob(this.options.profileId, command.jobId, requiredRevision(command.expectedRevision));
        return { deleted: true, jobId: command.jobId };
      case "jobs.pause": return this.options.management.pauseJob(this.options.profileId, command.jobId, requiredRevision(command.expectedRevision));
      case "jobs.resume": return this.options.management.resumeJob(this.options.profileId, command.jobId, requiredRevision(command.expectedRevision));
      case "jobs.run": return this.options.management.runJob(this.options.profileId, command.jobId, requiredRevision(command.expectedRevision));
      case "jobs.migrate": {
        if (!this.options.migrationCoordinator) throw new Error("This Hermes host does not expose job migration.");
        return this.options.migrationCoordinator.migrate({
          migrationId: command.migrationId,
          sourceHarnessId: this.options.harnessId,
          sourceProfileId: this.options.profileId,
          sourceJobId: command.jobId,
          expectedSourceRevision: requiredRevision(command.expectedRevision),
          targetHarnessId: command.targetHarnessId,
          targetHostDeviceId: command.targetHostDeviceId,
          targetProfileId: command.targetProfileId,
          targetAuthorityEpoch: command.targetAuthorityEpoch,
        });
      }
      case "features.status": return this.options.management.featureStatus(this.options.profileId);
      case "features.configure": return this.options.management.configureFeature(this.options.profileId, command.feature, asRecord(command.configuration));
      case "model.status": return this.options.management.modelStatus(this.options.profileId);
      case "model.configure":
        await this.readProfile(this.options.profileId, command.expectedProfileRevision);
        return this.options.management.configureModel(this.options.profileId, command.connectionId, command.model, command.expectedProfileRevision);
      case "model.catalog": {
        if (!this.options.management.modelCatalog) throw new Error("This Hermes host does not expose a model catalog.");
        return this.options.management.modelCatalog(this.options.profileId);
      }
      case "model.assign": {
        if (!this.options.management.assignModelPurpose) throw new Error("This Hermes host does not expose model assignments.");
        return this.options.management.assignModelPurpose(this.options.profileId, command.purpose, command.reference);
      }
      case "device.settings": {
        if (!this.options.deviceSettings) throw new Error("This Hermes host does not expose device settings.");
        return deviceSettingsResultSchema.parse(await this.options.deviceSettings(command.voiceModel));
      }
      case "device.runtimes.read":
        return this.runtimeSnapshot(await this.requireDeviceRuntimes().read());
      case "device.runtimes.mutate": {
        const { keepModelReady, voiceModel, backgroundServiceEnabled, selectInstallation, maxVramPercent, inferenceHostingEnabled } = command;
        return this.runtimeSnapshot(await this.requireDeviceRuntimes().mutate(deviceRuntimeMutationSchema.parse({
          keepModelReady, voiceModel, backgroundServiceEnabled, selectInstallation, maxVramPercent, inferenceHostingEnabled,
        })));
      }
      case "device.runtimes.setupModel": {
        const result = deviceRuntimeSetupModelResultSchema.parse(await this.requireDeviceRuntimes().setupModel(command.model));
        if (result.snapshot) this.runtimeSnapshot(result.snapshot);
        return result;
      }
      case "device.runtimes.removeModel": {
        const result = deviceRuntimeRemoveModelResultSchema.parse(await this.requireDeviceRuntimes().removeModel(command.model));
        this.runtimeSnapshot(result.snapshot);
        return result;
      }
      case "device.runtimes.retrySetup":
        return deviceRuntimeRetrySetupResultSchema.parse(await this.requireDeviceRuntimes().retrySetup());
      case "device.runtimes.updateManaged": {
        const result = deviceRuntimeUpdateManagedResultSchema.parse(await this.requireDeviceRuntimes().updateManaged());
        this.runtimeSnapshot(result.snapshot);
        return result;
      }
      case "device.runtimes.manageModels": {
        const commandFields = asRecord(command.command);
        if (typeof commandFields.operation !== "string" || !commandFields.operation) throw new Error("Invalid Hermes models command.");
        // Another device answers approvals through the conversation, which binds the exact action and records who decided.
        if (commandFields.operation === "bot_approval_answer") throw new Error("Approvals are answered in the conversation.");
        // Hermes owns the operation-specific command validation.
        return this.requireDeviceRuntimes().manageModels(commandFields as HermesModelsCommand);
      }
      case "role.execute": {
        if (!this.options.management.executeRoleTurn) throw new Error("This Hermes host does not expose role execution.");
        if (command.profileId !== this.options.profileId) {
          throw new Error("Role execution targets another Hermes profile.");
        }
        const executed = await this.options.management.executeRoleTurn(
          command.profileId,
          command.prompt,
          command.modelOverride,
          { idempotencyKey: command.commandId },
        );
        return roleExecuteResultSchema.parse({
          ...executed,
          profileId: command.profileId,
          hostDeviceId: this.options.hostDeviceId,
        });
      }
    }
  }

  private requireProfile(profileId: string): void {
    if (profileId !== this.options.profileId) throw new Error("Harness command targets another profile.");
  }

  private requireMutableProfile(profileId: string): void {
    this.requireProfile(profileId);
    if (profileId === "assistant-companion" || profileId === "default") {
      throw new Error("Built-in Hermes profiles are protected.");
    }
  }

  private requireDeviceRuntimes(): DeviceRuntimesHandler {
    if (!this.options.deviceRuntimes) throw new Error("This Hermes host does not expose device runtimes.");
    return this.options.deviceRuntimes;
  }

  private runtimeSnapshot(value: unknown): DeviceRuntimeSnapshot {
    const snapshot = deviceRuntimeSnapshotSchema.parse(value);
    if (snapshot.deviceId !== this.options.hostDeviceId) throw new Error("Runtime snapshot belongs to another device.");
    return snapshot;
  }

  private async controlProfile(command: HermesModelsCommand) {
    if (!this.options.profileControl) throw new Error("This Hermes host does not expose native profile editing.");
    const result = await this.options.profileControl(command);
    if (result.status !== "ok") throw new Error(result.reason ?? "Hermes could not complete the profile request.");
    return result;
  }

  private async readProfile(profileId: string, expectedRevision?: string) {
    const result = await this.controlProfile({ operation: "profile_read", profileId });
    const profile = harnessEditableProfileSchema.parse(result.profile);
    if (profile.profileId !== profileId) throw new Error("Unexpected Hermes profile readback.");
    if (expectedRevision !== undefined && profile.revision !== expectedRevision) {
      throw new HermesProfileRevisionConflictError(profile);
    }
    return profile;
  }

  private async saveProfile(
    profile: Awaited<ReturnType<HermesHarnessCommandExecutor["readProfile"]>>,
    patch: { displayName?: string; description?: string; instructions?: string },
  ) {
    return harnessEditableProfileSchema.parse((await this.mutateProfile({
      operation: "profile_save",
      profileId: profile.profileId,
      displayName: patch.displayName ?? profile.displayName,
      description: patch.description ?? profile.description,
      instructions: patch.instructions ?? profile.instructions,
      expectedRevision: profile.revision,
    })).profile);
  }

  private async mutateProfile(command: Extract<HermesModelsCommand, { operation: "profile_save" | "profile_delete" }>) {
    try {
      return await this.controlProfile(command);
    } catch (error) {
      // Native settings can edit the profile between our read and the mutation.
      // The native owner rejects the stale write before touching the files.
      await this.readProfile(command.profileId, command.expectedRevision).catch((readError: unknown) => {
        if (readError instanceof HermesProfileRevisionConflictError) throw readError;
      });
      throw error;
    }
  }

  private async serialize<T>(operation: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const prior = this.mutationLane;
    this.mutationLane = new Promise<void>((resolve) => { release = resolve; });
    await prior;
    try { return await operation(); }
    finally { release(); }
  }
}

function requiredRevision(value: number | undefined): number {
  if (value === undefined) throw new Error("A canonical expected revision is required for this Hermes job mutation.");
  return value;
}
function canonicalRevisionFrom(payload: unknown): number | undefined {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  const value = (payload as Record<string, unknown>).revision;
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
}
function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Hermes feature configuration must be an object.");
  return value as Record<string, unknown>;
}

class HermesExecutionUncertainError extends Error {
  constructor() {
    super("This Hermes action may already have been dispatched, but its result could not be confirmed. Refresh tasks and inspect the job or run history before starting a new action.");
  }
}
