import { z } from "zod";

const id = z.string().trim().min(1).max(128);
const isoDate = z.string().datetime({ offset: true });
const boundedText = z.string().max(16 * 1024);

export const memoryTrustClassSchema = z.enum([
  "explicit_user",
  "user_approved",
  "assistant_inference",
  "tool_evidence",
  "untrusted_external",
]);

export const memoryProviderCapabilitiesSchema = z.object({
  search: z.boolean(),
  inspect: z.boolean(),
  correct: z.boolean(),
  forget: z.boolean(),
  pin: z.boolean(),
  flush: z.boolean(),
  export: z.boolean(),
  restore: z.boolean(),
}).strict();

export const memoryProviderHealthSchema = z.enum([
  "off",
  "setting_up",
  "ready",
  "attention",
]);

export const memoryProviderStatusSchema = z.object({
  providerId: id,
  displayName: z.string().trim().min(1).max(128),
  version: z.string().trim().min(1).max(128).nullable(),
  namespace: id,
  health: memoryProviderHealthSchema,
  capabilities: memoryProviderCapabilitiesSchema,
  lastSuccessfulSyncAt: isoDate.nullable(),
  message: z.string().trim().max(1024).nullable(),
  updatedAt: isoDate,
}).strict();

export const memoryProvenanceSchema = z.object({
  sourceMessageIds: z.array(id).max(128),
  sourceFromCursor: z.string().regex(/^(0|[1-9][0-9]{0,19})$/).nullable(),
  sourceThroughCursor: z.string().regex(/^(0|[1-9][0-9]{0,19})$/).nullable(),
  trustClass: memoryTrustClassSchema,
  observedAt: isoDate.nullable(),
}).strict().superRefine((provenance, context) => {
  if (
    provenance.sourceFromCursor !== null
    && provenance.sourceThroughCursor !== null
    && BigInt(provenance.sourceFromCursor) > BigInt(provenance.sourceThroughCursor)
  ) {
    context.addIssue({
      code: "custom",
      path: ["sourceThroughCursor"],
      message: "Memory provenance cursor range is reversed.",
    });
  }
});

export const memoryRecordSummarySchema = z.object({
  memoryId: id,
  title: z.string().trim().min(1).max(512),
  summary: boundedText,
  pinned: z.boolean(),
  superseded: z.boolean(),
  confidence: z.number().min(0).max(1).nullable(),
  validFrom: isoDate.nullable(),
  validThrough: isoDate.nullable(),
  provenance: memoryProvenanceSchema,
}).strict();

export const readOnlyMemoryControlRequestSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("status") }).strict(),
  z.object({
    kind: z.literal("list"),
    limit: z.number().int().min(1).max(100).default(20),
  }).strict(),
  z.object({
    kind: z.literal("search"),
    query: z.string().trim().min(1).max(512),
    limit: z.number().int().min(1).max(100).default(20),
  }).strict(),
  z.object({ kind: z.literal("inspect"), memoryId: id }).strict(),
]);

export const memoryControlRequestSchema = z.discriminatedUnion("kind", [
  ...readOnlyMemoryControlRequestSchema.options,
  z.object({ kind: z.literal("flush") }).strict(),
  z.object({
    kind: z.literal("correct"),
    memoryId: id,
    correction: boundedText,
  }).strict(),
  z.object({ kind: z.literal("forget"), memoryId: id }).strict(),
  z.object({
    kind: z.literal("pin"),
    memoryId: id,
    pinned: z.boolean(),
  }).strict(),
  z.object({ kind: z.literal("export") }).strict(),
  z.object({ kind: z.literal("restore"), artifactId: id }).strict(),
]);

export const memoryControlResultSchema = z.object({
  status: memoryProviderStatusSchema,
  records: z.array(memoryRecordSummarySchema).max(100).default([]),
  artifactId: id.nullable().default(null),
}).strict();

export type MemoryTrustClass = z.infer<typeof memoryTrustClassSchema>;
export type MemoryProviderCapabilities = z.infer<typeof memoryProviderCapabilitiesSchema>;
export type MemoryProviderHealth = z.infer<typeof memoryProviderHealthSchema>;
export type MemoryProviderStatus = z.infer<typeof memoryProviderStatusSchema>;
export type MemoryProvenance = z.infer<typeof memoryProvenanceSchema>;
export type MemoryRecordSummary = z.infer<typeof memoryRecordSummarySchema>;
export type ReadOnlyMemoryControlRequest = z.infer<
  typeof readOnlyMemoryControlRequestSchema
>;
export type MemoryControlRequest = z.infer<typeof memoryControlRequestSchema>;
export type MemoryControlResult = z.infer<typeof memoryControlResultSchema>;
