import { z } from "zod";

// Application maintenance only: no URLs, executables, shell commands, or updater
// policy can be supplied by a client. The selected host owns its signed channel.
export const hostMaintenanceRequestSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("check") }).strict(),
  z.object({ action: z.literal("status") }).strict(),
  z.object({ action: z.literal("prepare_update"), operationId: z.string().uuid(), issuedAtMs: z.number().int().nonnegative().safe(), expectedVersion: z.string().min(1).max(80) }).strict(),
  z.object({ action: z.literal("prepare_restart"), operationId: z.string().uuid(), issuedAtMs: z.number().int().nonnegative().safe() }).strict(),
  z.object({ action: z.literal("execute"), operationId: z.string().uuid() }).strict(),
]);

export const hostMaintenanceResultSchema = z.object({
  product: z.string().min(1).max(128),
  currentVersion: z.string().min(1).max(80),
  availableVersion: z.string().min(1).max(80).nullable(),
  operationId: z.string().uuid().nullable(),
  phase: z.enum(["idle", "ready", "restarting", "succeeded", "busy", "failed", "interrupted"]),
  message: z.string().max(512),
}).strict();

export type HostMaintenanceRequest = z.infer<typeof hostMaintenanceRequestSchema>;
export type HostMaintenanceResult = z.infer<typeof hostMaintenanceResultSchema>;
