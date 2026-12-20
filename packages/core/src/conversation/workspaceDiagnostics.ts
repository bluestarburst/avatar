import { z } from "zod";
import { conversationCursorSchema } from "./workspaceProtocol.js";

export const ASSISTANT_CONVERSATION_DIAGNOSTICS_VERSION = 1;

const countSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

export const conversationMigrationStepSchema = z.enum([
  "open_database",
  "read_schema_version",
  "verify_pre_migration",
  "create_backup",
  "apply_migrations",
  "migrate_client_projection",
  "migrate_legacy_sessions",
  "verify_post_migration",
  "secure_permissions",
]);

export type ConversationMigrationStep = z.infer<
  typeof conversationMigrationStepSchema
>;

export const conversationQueryLatencyBucketsSchema = z.object({
  under5Ms: countSchema,
  under20Ms: countSchema,
  under100Ms: countSchema,
  under500Ms: countSchema,
  atLeast500Ms: countSchema,
}).strict();

const occurredAtSchema = z.string().datetime({ offset: true });
const operationalEventBase = {
  occurredAt: occurredAtSchema,
  count: countSchema.min(1),
};

export const conversationOperationalEventSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("migration"),
    ...operationalEventBase,
    step: conversationMigrationStepSchema,
    outcome: z.enum(["started", "succeeded", "failed"]),
  }).strict(),
  z.object({
    kind: z.literal("query_latency"),
    ...operationalEventBase,
    bucket: z.enum([
      "under_5_ms",
      "under_20_ms",
      "under_100_ms",
      "under_500_ms",
      "at_least_500_ms",
    ]),
  }).strict(),
  z.object({
    kind: z.enum([
      "database_busy",
      "database_full",
      "snapshot_created",
      "snapshot_rejected",
      "duplicate_command",
    ]),
    ...operationalEventBase,
  }).strict(),
  z.object({
    kind: z.literal("outbox_state_transition"),
    ...operationalEventBase,
    state: z.enum([
      "pending",
      "leased",
      "retry_scheduled",
      "dead_letter",
      "acknowledged",
    ]),
  }).strict(),
]);

export const conversationWorkspaceDiagnosticsSchema = z.object({
  diagnosticsVersion: z.literal(ASSISTANT_CONVERSATION_DIAGNOSTICS_VERSION),
  capturedAt: z.string().datetime({ offset: true }),
  repositoryMode: z.enum(["host", "client"]),
  database: z.object({
    schemaVersion: countSchema,
    health: z.enum(["healthy", "degraded", "read_only"]),
    quickCheckOk: z.boolean(),
    migrationState: z.enum(["current", "upgrade_required", "failed", "downgrade_refused"]),
    migrationStep: conversationMigrationStepSchema.nullable(),
    failureCode: z.enum([
      "none",
      "database_busy",
      "database_corrupt",
      "database_full",
      "low_storage",
      "migration_failed",
      "newer_schema",
      "io_error",
    ]),
    queryLatency: conversationQueryLatencyBucketsSchema,
    busyCount: countSchema,
    storageFullCount: countSchema,
  }).strict(),
  synchronization: z.object({
    currentCursor: conversationCursorSchema,
    oldestRetainedCursor: conversationCursorSchema,
    cursorLag: countSchema.nullable(),
    retainedSnapshotCount: countSchema,
    retainedSnapshotBytes: countSchema,
    snapshotCreatedCount: countSchema,
    snapshotRejectedCount: countSchema,
    duplicateCommandCount: countSchema,
  }).strict(),
  outbox: z.object({
    pending: countSchema,
    leased: countSchema,
    retryScheduled: countSchema,
    deadLetter: countSchema,
  }).strict(),
  clientProjection: z.object({
    rebuildRequired: z.boolean(),
    conversationCount: countSchema,
    draftCount: countSchema,
    queuedCommandCount: countSchema,
  }).strict().nullable(),
  recentEvents: z.array(conversationOperationalEventSchema).max(128),
}).strict();

export type ConversationWorkspaceDiagnostics = z.infer<
  typeof conversationWorkspaceDiagnosticsSchema
>;

const FORBIDDEN_DIAGNOSTIC_KEYS = new Set([
  "text",
  "textcontent",
  "content",
  "transcript",
  "transcriptparts",
  "message",
  "messages",
  "parts",
  "prompt",
  "response",
  "token",
  "apitoken",
  "accesstoken",
  "refreshtoken",
  "secret",
  "credential",
  "credentialstore",
  "key",
  "signingkey",
  "pairingkey",
  "privatekey",
  "publickey",
  "audio",
  "microphone",
  "microphoneaudio",
  "pcm",
  "samples",
  "arguments",
  "toolarguments",
  "fabricarguments",
  "result",
  "toolresult",
  "fabricresults",
  "payload",
  "toolpayload",
]);

/**
 * Parses the fixed diagnostics contract and then performs a recursive
 * defense-in-depth key audit. Diagnostics are operational counters only; they
 * must never become an escape hatch for transcript, credential, microphone, or
 * Fabric payload data.
 */
export function parseConversationWorkspaceDiagnostics(
  value: unknown,
): ConversationWorkspaceDiagnostics {
  assertNoForbiddenDiagnosticKeys(value);
  return conversationWorkspaceDiagnosticsSchema.parse(value);
}

export function serializeConversationWorkspaceDiagnostics(
  value: ConversationWorkspaceDiagnostics,
): string {
  return `${JSON.stringify(parseConversationWorkspaceDiagnostics(value), null, 2)}\n`;
}

export type ConversationDiagnosticsUiAction = "load" | "export" | "recover";

/**
 * Converts an operational failure into a fixed, content-free UI message.
 * Callers intentionally do not pass the native exception: SQLite errors can
 * contain local paths and provider errors can contain sensitive values.
 */
export function conversationDiagnosticsFailureMessage(
  action: ConversationDiagnosticsUiAction,
): string {
  switch (action) {
    case "load":
      return "Local conversation diagnostics are temporarily unavailable.";
    case "export":
      return "The redacted diagnostics export could not be created.";
    case "recover":
      return "Writable storage could not be restored. Check free space and try again.";
  }
}

function assertNoForbiddenDiagnosticKeys(
  value: unknown,
  seen = new Set<object>(),
): void {
  if (value === null || typeof value !== "object") return;
  if (seen.has(value)) {
    throw new Error("Conversation diagnostics contain a cyclic value.");
  }
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) assertNoForbiddenDiagnosticKeys(item, seen);
    return;
  }
  for (const [key, child] of Object.entries(value)) {
    const normalized = key.replaceAll(/[^a-z0-9]/gi, "").toLowerCase();
    if (FORBIDDEN_DIAGNOSTIC_KEYS.has(normalized)) {
      throw new Error(`Conversation diagnostics contain forbidden field "${key}".`);
    }
    assertNoForbiddenDiagnosticKeys(child, seen);
  }
}
