import { z } from "zod";

const id = z.string().trim().min(1).max(128);
const isoDate = z.string().datetime({ offset: true });
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const opaqueInteger = z.string().regex(/^(0|[1-9][0-9]{0,19})$/);

export const conversationModeSchema = z.enum(["chat", "assistant"]);

export const assistantTurnPreconditionSchema = z.object({
  expectedHeadCursor: opaqueInteger,
  expectedRevision: opaqueInteger,
  expectedIdle: z.literal(true),
}).strict();

export const assistantTurnGateSchema = z.object({
  runId: id,
  commandId: id,
  ownerDeviceId: id,
  claimedAt: isoDate,
}).strict();

export const assistantTimelineProjectionSchema = z.object({
  logicalAssistantId: id,
  gate: assistantTurnGateSchema.nullable(),
}).strict();

export const harnessSessionLineageReasonSchema = z.enum([
  "initial",
  "compaction",
  "recovery",
  "migration",
  "manual_reset",
]);

export const harnessSessionLineageEntrySchema = z.object({
  lineageEntryId: id,
  logicalAssistantId: id,
  conversationId: id,
  adapterId: id,
  harnessKind: z.enum(["hermes", "openclaw"]),
  harnessSessionId: id,
  parentLineageEntryId: id.nullable(),
  checkpointId: id.nullable(),
  reason: harnessSessionLineageReasonSchema,
  sourceHeadCursor: opaqueInteger,
  createdAt: isoDate,
  retiredAt: isoDate.nullable(),
}).strict();

export const compactionCheckpointSchema = z.object({
  checkpointId: id,
  logicalAssistantId: id,
  conversationId: id,
  parentCheckpointId: id.nullable(),
  sourceFromCursor: opaqueInteger,
  sourceThroughCursor: opaqueInteger,
  sourceDigest: digest,
  harnessKind: z.enum(["hermes", "openclaw"]),
  harnessVersion: z.string().trim().min(1).max(128).nullable(),
  modelId: z.string().trim().min(1).max(256).nullable(),
  promptVersion: z.string().trim().min(1).max(128).nullable(),
  continuationSessionId: id,
  createdAt: isoDate,
}).strict().superRefine((checkpoint, context) => {
  if (BigInt(checkpoint.sourceFromCursor) > BigInt(checkpoint.sourceThroughCursor)) {
    context.addIssue({
      code: "custom",
      path: ["sourceThroughCursor"],
      message: "Checkpoint cursor range is reversed.",
    });
  }
});

export type ConversationMode = z.infer<typeof conversationModeSchema>;
export type AssistantTurnPrecondition = z.infer<typeof assistantTurnPreconditionSchema>;
export type AssistantTurnGate = z.infer<typeof assistantTurnGateSchema>;
export type AssistantTimelineProjection = z.infer<typeof assistantTimelineProjectionSchema>;
export type HarnessSessionLineageReason = z.infer<typeof harnessSessionLineageReasonSchema>;
export type HarnessSessionLineageEntry = z.infer<typeof harnessSessionLineageEntrySchema>;
export type CompactionCheckpoint = z.infer<typeof compactionCheckpointSchema>;
