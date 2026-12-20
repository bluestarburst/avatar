import { z } from "zod";
import type { HarnessDeliveryRepository, HarnessEventRepository, HarnessOutboxEntry } from "./delivery.js";
import {
  harnessAckEnvelopeSchema,
  harnessCommandEnvelopeSchema,
  harnessResultEnvelopeSchema,
  harnessEventEnvelopeSchema,
  type HarnessAckEnvelope,
  type HarnessCommandEnvelope,
  type HarnessResultEnvelope,
  type HarnessEventEnvelope,
  jobMigrationSchema,
  type JobMigration,
} from "./protocol.js";
import type { JobMigrationRepository } from "./jobMigration.js";
import type { HarnessFleetProjection } from "./projections.js";
import { roleRoutingConfigurationSchema, type RoleRoutingConfiguration } from "./assistantRoles.js";

export type HarnessStoreRequest =
  | { type: "initialize" }
  | { type: "get_or_create_authority"; host_device_id: string }
  | { type: "rotate_authority"; host_device_id: string }
  | { type: "enqueue"; message: HarnessCommandEnvelope }
  | { type: "pending"; target_device_id?: string }
  | { type: "record_attempt"; message_id: string; at: string }
  | { type: "discard"; message_id: string; reason: "expired" | "revoked" | "cancelled"; at: string }
  | { type: "acknowledge"; ack: HarnessAckEnvelope }
  | { type: "result"; command_id: string }
  | { type: "claim_execution"; key: string }
  | { type: "record_result"; result: HarnessResultEnvelope }
  | { type: "next_event_position" }
  | { type: "append_event"; event: HarnessEventEnvelope }
  | { type: "events_after"; target_device_id: string; cursor?: string }
  | { type: "load_projection"; host_device_id: string; authority_epoch: string }
  | { type: "save_projection"; host_device_id: string; authority_epoch: string; projection: HarnessFleetProjection }
  | { type: "save_migration"; migration: JobMigration }
  | { type: "load_migration"; migration_id: string }
  | { type: "recoverable_migrations" }
  | { type: "load_role_routing" }
  | { type: "save_role_routing"; routing: RoleRoutingConfiguration };

export type HarnessStoreInvoker = (request: HarnessStoreRequest) => Promise<unknown>;

const authorityResultSchema = z.object({ authorityEpoch: z.string().min(1), generation: z.number().int().positive() }).strict();
const pendingResultSchema = z.object({
  entries: z.array(z.object({
    message: harnessCommandEnvelopeSchema,
    attemptCount: z.number().int().nonnegative(),
    lastAttemptAt: z.string().optional().nullable(),
  }).strict()),
}).strict();

export class DurableHarnessFleetRepository implements HarnessDeliveryRepository, HarnessEventRepository, JobMigrationRepository {
  constructor(private readonly invoke: HarnessStoreInvoker) {}

  async initialize(): Promise<void> { await this.invoke({ type: "initialize" }); }

  async authority(hostDeviceId: string): Promise<{ authorityEpoch: string; generation: number }> {
    return authorityResultSchema.parse(await this.invoke({ type: "get_or_create_authority", host_device_id: hostDeviceId }));
  }

  async rotateAuthority(hostDeviceId: string): Promise<{ authorityEpoch: string; generation: number }> {
    return authorityResultSchema.parse(await this.invoke({ type: "rotate_authority", host_device_id: hostDeviceId }));
  }

  async enqueue(message: HarnessCommandEnvelope): Promise<void> {
    await this.invoke({ type: "enqueue", message: harnessCommandEnvelopeSchema.parse(message) });
  }

  async pending(targetDeviceId?: string): Promise<HarnessOutboxEntry[]> {
    const result = pendingResultSchema.parse(await this.invoke({ type: "pending", target_device_id: targetDeviceId }));
    return result.entries.map((entry) => ({
      message: entry.message,
      attemptCount: entry.attemptCount,
      lastAttemptAt: entry.lastAttemptAt ?? undefined,
    }));
  }

  async recordAttempt(messageId: string, at: string): Promise<void> {
    await this.invoke({ type: "record_attempt", message_id: messageId, at });
  }

  async discard(messageId: string, reason: "expired" | "revoked" | "cancelled", at: string): Promise<boolean> {
    return z.object({ discarded: z.boolean() }).strict().parse(
      await this.invoke({ type: "discard", message_id: messageId, reason, at }),
    ).discarded;
  }

  async acknowledge(ack: HarnessAckEnvelope): Promise<boolean> {
    const value = z.object({ acknowledged: z.boolean() }).strict().parse(
      await this.invoke({ type: "acknowledge", ack: harnessAckEnvelopeSchema.parse(ack) }),
    );
    return value.acknowledged;
  }

  async result(commandId: string): Promise<HarnessResultEnvelope | undefined> {
    const value = z.object({ result: harnessResultEnvelopeSchema.optional().nullable() }).strict().parse(
      await this.invoke({ type: "result", command_id: commandId }),
    );
    return value.result ?? undefined;
  }

  async claimExecution(key: string): Promise<boolean> {
    return z.object({ claimed: z.boolean() }).strict().parse(
      await this.invoke({ type: "claim_execution", key }),
    ).claimed;
  }

  async recordResult(result: HarnessResultEnvelope): Promise<"stored" | "duplicate"> {
    return z.object({ status: z.enum(["stored", "duplicate"]) }).strict().parse(
      await this.invoke({ type: "record_result", result: harnessResultEnvelopeSchema.parse(result) }),
    ).status;
  }

  async nextEventPosition(): Promise<{ sequence: number; cursor: string }> {
    return z.object({ sequence: z.number().int().positive(), cursor: z.string().min(1) }).strict().parse(
      await this.invoke({ type: "next_event_position" }),
    );
  }

  async appendEvent(event: HarnessEventEnvelope): Promise<"stored" | "duplicate"> {
    return z.object({ status: z.enum(["stored", "duplicate"]) }).strict().parse(
      await this.invoke({ type: "append_event", event: harnessEventEnvelopeSchema.parse(event) }),
    ).status;
  }

  async eventsAfter(targetDeviceId: string, cursor?: string): Promise<HarnessEventEnvelope[]> {
    return z.object({ events: z.array(harnessEventEnvelopeSchema) }).strict().parse(
      await this.invoke({ type: "events_after", target_device_id: targetDeviceId, cursor }),
    ).events;
  }

  async loadProjection(hostDeviceId: string, authorityEpoch: string): Promise<HarnessFleetProjection | undefined> {
    const value = z.object({ projection: z.unknown().optional().nullable() }).strict().parse(
      await this.invoke({ type: "load_projection", host_device_id: hostDeviceId, authority_epoch: authorityEpoch }),
    );
    return value.projection ? value.projection as HarnessFleetProjection : undefined;
  }

  async saveProjection(hostDeviceId: string, authorityEpoch: string, projection: HarnessFleetProjection): Promise<void> {
    await this.invoke({ type: "save_projection", host_device_id: hostDeviceId, authority_epoch: authorityEpoch, projection });
  }

  async saveMigration(migration: JobMigration): Promise<void> {
    await this.invoke({ type: "save_migration", migration: jobMigrationSchema.parse(migration) });
  }

  async loadMigration(migrationId: string): Promise<JobMigration | undefined> {
    const value = z.object({ migration: jobMigrationSchema.optional().nullable() }).strict().parse(
      await this.invoke({ type: "load_migration", migration_id: migrationId }),
    );
    return value.migration ?? undefined;
  }

  /** This device's per-profile host and backup choices. Corrupt rows read as unset. */
  async loadRoleRouting(): Promise<RoleRoutingConfiguration | undefined> {
    const value = z.object({ routing: z.unknown().optional().nullable() }).strict().parse(
      await this.invoke({ type: "load_role_routing" }),
    );
    const parsed = roleRoutingConfigurationSchema.safeParse(value.routing);
    return parsed.success ? parsed.data : undefined;
  }

  async saveRoleRouting(routing: RoleRoutingConfiguration): Promise<void> {
    await this.invoke({ type: "save_role_routing", routing: roleRoutingConfigurationSchema.parse(routing) });
  }

  async recoverableMigrations(): Promise<JobMigration[]> {
    return z.object({ migrations: z.array(jobMigrationSchema) }).strict().parse(
      await this.invoke({ type: "recoverable_migrations" }),
    ).migrations;
  }
}
