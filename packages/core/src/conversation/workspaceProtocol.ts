import { deviceStateSnapshotSchema } from "./deviceState.js";
import { isReplicationPayload, replicationPayloadSchemas, turnReplicationPayloadSchemas } from "./replicated/replicationPayload.js";
import { hostMaintenanceRequestSchema, hostMaintenanceResultSchema } from "./hostMaintenance.js";
import { voiceCallRequestSchema, voiceCallStateSchema } from "./voiceCall.js";
import { z } from "zod";
import type { PairingIdentity } from "./deviceIdentity.js";
import {
  assistantTimelineProjectionSchema,
  conversationModeSchema,
} from "./assistantIdentity.js";
import {
  memoryControlResultSchema,
  readOnlyMemoryControlRequestSchema,
} from "./memoryContract.js";

export const ASSISTANT_REPLICATION_PROTOCOL_VERSION = "2.0";
export const ASSISTANT_CONVERSATION_WORKSPACE_PROTOCOL_VERSION = "1.5";
export const ASSISTANT_CONVERSATION_PROJECTION_SNAPSHOT_SCHEMA_VERSION = 1;
export const ASSISTANT_CONVERSATION_DEFAULT_PAGE_SIZE = 50;
export const ASSISTANT_CONVERSATION_MAX_PAGE_SIZE = 250;
export const ASSISTANT_CONVERSATION_TARGET_PAGE_BYTES = 256 * 1024;
export const ASSISTANT_CONVERSATION_SNAPSHOT_MAX_PAGE_BYTES = 128 * 1024;
export const ASSISTANT_CONVERSATION_SNAPSHOT_MAX_TOTAL_BYTES = 32 * 1024 * 1024;
export const ASSISTANT_CONVERSATION_SNAPSHOT_MAX_ITEMS = 100_000;
export const ASSISTANT_CONVERSATION_SNAPSHOT_MAX_CONVERSATIONS = 1_000;
export const ASSISTANT_CONVERSATION_SNAPSHOT_MAX_PAGES = 512;
export const ASSISTANT_CONVERSATION_MAX_DURABLE_COMMAND_AGE_MS = 90 * 24 * 60 * 60 * 1000;

const id = z.string().trim().min(1).max(128);
const isoDate = z.string().datetime({ offset: true });
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const signature = z.string().regex(/^[A-Za-z0-9_-]{32,2048}$/);
const opaqueInteger = z.string().regex(/^(0|[1-9][0-9]{0,19})$/);
const title = z.string().trim().min(1).max(512);
const boundedText = z.string().max(16 * 1024);
const pageLimit = z.number().int().positive().max(ASSISTANT_CONVERSATION_MAX_PAGE_SIZE);
const snapshotPageBytes = z.number().int().min(4 * 1024)
  .max(ASSISTANT_CONVERSATION_SNAPSHOT_MAX_PAGE_BYTES);

export const conversationCursorSchema = opaqueInteger.brand<"ConversationCursor">();
export const conversationRevisionSchema = opaqueInteger.brand<"ConversationRevision">();
export const conversationMessageOrdinalSchema = opaqueInteger.brand<"ConversationMessageOrdinal">();

export const conversationVisibilitySchema = z.enum([
  "all_paired_devices",
  "selected_devices",
]);

export const conversationSummarySchema = z.object({
  conversationId: id,
  conversationMode: conversationModeSchema.default("chat"),
  assistant: assistantTimelineProjectionSchema.nullable().default(null),
  hostDeviceId: id,
  hostEpoch: id,
  title,
  titleSource: z.enum(["user", "generated", "fallback"]),
  visibility: conversationVisibilitySchema,
  revision: conversationRevisionSchema,
  headCursor: conversationCursorSchema,
  latestMessageOrdinal: conversationMessageOrdinalSchema.nullable(),
  latestMessageId: id.nullable(),
  latestPreview: z.string().max(1024).nullable(),
  latestRunState: z.enum([
    "idle",
    "queued",
    "running",
    "cancelling",
    "cancelled",
    "complete",
    "error",
    "interrupted",
  ]),
  createdByDeviceId: id,
  createdAt: isoDate,
  updatedAt: isoDate,
  archivedAt: isoDate.nullable(),
}).strict();

export const conversationMemberSchema = z.object({
  conversationId: id,
  deviceId: id,
  role: z.enum(["owner", "member"]),
  joinedAt: isoDate,
  revokedAt: isoDate.nullable(),
  historyFromCursor: conversationCursorSchema.nullable(),
}).strict();

const canonicalPartBase = z.object({
  partId: id,
  messageId: id,
  ordinal: z.number().int().nonnegative(),
  status: z.enum(["pending", "streaming", "final", "cancelled", "error"]),
}).strict();

export const toolResultImageSchema = z.object({
  assetId: z.string().regex(/^[a-f0-9]{64}$/u),
  mimeType: z.enum(["image/png", "image/jpeg", "image/webp"]),
  byteLength: z.number().int().positive().max(8 * 1024 * 1024),
}).strict();

export const toolResultImageRequestSchema = z.object({
  requestId: id,
  conversationId: id,
  messageId: id,
  toolCallId: id,
  image: toolResultImageSchema,
}).strict();
export type ToolResultImage = z.infer<typeof toolResultImageSchema>;
export type ToolResultImageRequest = z.infer<typeof toolResultImageRequestSchema>;

export const markdownReportSchema = z.object({
  assetId: z.string().regex(/^[a-f0-9]{64}$/u),
  byteLength: z.number().int().positive().max(1024 * 1024),
  title: z.string().min(1).max(128).regex(/^[A-Za-z0-9_.-]+\.md$/u),
}).strict();
export type MarkdownReport = z.infer<typeof markdownReportSchema>;

export const markdownReportRequestSchema = z.object({
  requestId: id,
  conversationId: id,
  messageId: id,
  partId: id,
  report: markdownReportSchema,
}).strict();
export type MarkdownReportRequest = z.infer<typeof markdownReportRequestSchema>;

/** Speech is bound to canonical text, or an exact range of a live assistant response. */
export const messageSpeechRequestSchema = z.object({
  requestId: id, conversationId: id, messageId: id,
  textDigest: digest, model: z.enum(["omnivoice", "pocket"]),
  speed: z.number().min(0.5).max(2),
  range: z.object({ start: z.number().int().min(0).max(20_000), end: z.number().int().min(1).max(20_000) }).strict().optional(),
  /** Set only for an in-call clause. The host streams PCM, or falls back to one WAV. */
  callId: z.string().uuid().optional(),
}).strict();
export type MessageSpeechRequest = z.infer<typeof messageSpeechRequestSchema>;
/** Host-owned voice installation. A client may ask the host to download its built-in voice. */
export const messageSpeechVoiceStatusSchema = z.object({
  installed: z.boolean(), installing: z.boolean(),
  state: z.string().max(32), stage: z.string().max(64), message: z.string().max(512),
  voiceName: z.string().max(128),
}).strict();
export type MessageSpeechVoiceStatus = z.infer<typeof messageSpeechVoiceStatusSchema>;
export const messageSpeechAudioSchema = z.object({
  assetId: digest, byteLength: z.number().int().min(44).max(8 * 1024 * 1024),
  mimeType: z.literal("audio/wav"),
}).strict();
export type MessageSpeechAudio = z.infer<typeof messageSpeechAudioSchema>;
export type MessageSpeechDelivery = MessageSpeechAudio | { streamed: true };

export const canonicalConversationPartSchema = z.discriminatedUnion("kind", [
  canonicalPartBase.extend({
    kind: z.literal("text"),
    text: boundedText,
    resultReports: z.array(markdownReportSchema).max(8).optional(),
  }).strict(),
  canonicalPartBase.extend({
    kind: z.literal("reasoning"),
    text: boundedText,
    collapsed: z.boolean().default(true),
  }).strict(),
  canonicalPartBase.extend({
    kind: z.literal("tool"),
    toolCallId: id,
    toolId: id,
    title,
    toolStatus: z.enum([
      "pending",
      "running",
      "approval_required",
      "succeeded",
      "failed",
      "cancelled",
    ]),
    summary: z.string().max(8 * 1024).nullable(),
    inputText: z.string().max(64 * 1024).nullable().optional(),
    resultText: z.string().max(64 * 1024).nullable().optional(),
    resultImages: z.array(toolResultImageSchema).max(16).optional(),
    resultReports: z.array(markdownReportSchema).max(8).optional(),
    providerId: id.nullable(),
    fabricAuditId: id.nullable(),
  }).strict(),
  canonicalPartBase.extend({
    kind: z.literal("source"),
    sourceId: id,
    title,
    url: z.string().url().max(4096),
    snippet: z.string().max(8 * 1024).nullable(),
  }).strict(),
  canonicalPartBase.extend({
    kind: z.literal("status"),
    statusLabel: z.string().trim().min(1).max(512),
  }).strict(),
  canonicalPartBase.extend({
    kind: z.literal("error"),
    code: id,
    message: boundedText,
    retryable: z.boolean(),
  }).strict(),
]);

export const canonicalConversationMessageSchema = z.object({
  messageId: id,
  conversationId: id,
  messageOrdinal: conversationMessageOrdinalSchema,
  role: z.enum(["user", "assistant", "system"]),
  authorDeviceId: id.nullable(),
  commandId: id.nullable(),
  runId: id.nullable(),
  status: z.enum(["queued", "streaming", "final", "cancelled", "error"]),
  text: z.string().max(256 * 1024),
  finishReason: z.enum(["stop", "length", "tool", "cancelled", "error"]).nullable(),
  createdAt: isoDate,
  finalizedAt: isoDate.nullable(),
  parts: z.array(canonicalConversationPartSchema).max(512),
}).strict();

export const conversationRunSummarySchema = z.object({
  runId: id,
  conversationId: id,
  userMessageId: id,
  assistantMessageId: id,
  requestedByDeviceId: id,
  harnessKind: z.enum(["hermes", "openclaw"]),
  state: z.enum([
    "queued",
    "running",
    "cancelling",
    "cancelled",
    "complete",
    "error",
    "interrupted",
  ]),
  startedAt: isoDate.nullable(),
  finishedAt: isoDate.nullable(),
  errorCode: id.nullable(),
  errorMessage: boundedText.nullable(),
}).strict();

export const conversationApprovalSummarySchema = z.object({
  permissionRequestId: id,
  conversationId: id,
  runId: id,
  toolCallId: id,
  approvalSubjectDigest: digest,
  title,
  description: boundedText,
  command: z.string().max(64 * 1024).nullable().optional(),
  allowSession: z.boolean().optional(),
  allowAlways: z.boolean().optional(),
  status: z.enum([
    "pending",
    "allowed_once",
    "allowed_session",
    "allowed_always",
    "denied_once",
    "denied_always",
    "cancelled",
    "expired",
    "applied",
  ]),
  requestedAt: isoDate,
  decidedAt: isoDate.nullable(),
  decidedByDeviceId: id.nullable(),
  fabricAuditId: id.nullable(),
}).strict();

const changeBase = z.object({
  changeId: id,
  cursor: conversationCursorSchema,
  conversationId: id,
  conversationRevision: conversationRevisionSchema,
  committedAt: isoDate,
}).strict();

export const canonicalConversationChangeSchema = z.discriminatedUnion("kind", [
  changeBase.extend({
    kind: z.literal("conversation_upsert"),
    conversation: conversationSummarySchema,
  }).strict(),
  changeBase.extend({
    kind: z.literal("conversation_tombstone"),
    archivedAt: isoDate,
  }).strict(),
  changeBase.extend({
    kind: z.literal("member_upsert"),
    member: conversationMemberSchema,
  }).strict(),
  changeBase.extend({
    kind: z.literal("message_upsert"),
    message: canonicalConversationMessageSchema,
  }).strict(),
  changeBase.extend({
    kind: z.literal("run_upsert"),
    run: conversationRunSummarySchema,
  }).strict(),
]);

export const conversationWorkspaceSnapshotItemSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("conversation"),
    conversation: conversationSummarySchema,
    members: z.array(conversationMemberSchema).max(10_000),
    runs: z.array(conversationRunSummarySchema).max(10_000),
    approvals: z.array(conversationApprovalSummarySchema).max(10_000),
    historyHasMore: z.boolean(),
    historyHighWaterCursor: conversationCursorSchema,
  }).strict(),
  z.object({
    kind: z.literal("message"),
    conversationId: id,
    message: canonicalConversationMessageSchema,
  }).strict(),
]);

const durableCommandBase = z.object({
  commandId: id,
  conversationId: id,
}).strict();

const requestBase = z.object({
  requestId: id,
}).strict();
const workspacePayloadSchemas = [
  ...replicationPayloadSchemas,
  ...turnReplicationPayloadSchemas,
  durableCommandBase.extend({
    kind: z.literal("cancel_run"),
    runId: id,
    reason: z.string().trim().min(1).max(1024).nullable(),
  }).strict(),
  durableCommandBase.extend({
    kind: z.literal("decide_approval"),
    runId: id,
    permissionRequestId: id,
    approvalSubjectDigest: digest,
    decision: z.enum([
      "allow_once",
      "allow_session",
      "allow_always",
      "deny_once",
      "deny_always",
      "cancel",
    ]),
  }).strict(),
  toolResultImageRequestSchema.extend({ kind: z.literal("request_tool_result_image") }),
  toolResultImageRequestSchema.extend({ kind: z.literal("tool_result_image_sent") }),
  markdownReportRequestSchema.extend({ kind: z.literal("request_markdown_report") }),
  markdownReportRequestSchema.extend({ kind: z.literal("markdown_report_sent") }),
  requestBase.extend({ kind: z.literal("prepare_message_speech"), conversationId: id, model: z.enum(["omnivoice", "pocket"]) }).strict(),
  requestBase.extend({ kind: z.literal("voice_call"), request: voiceCallRequestSchema }).strict(),
  requestBase.extend({ kind: z.literal("voice_call_state"), callId: z.string().uuid(), state: voiceCallStateSchema }).strict(),
  z.object({ kind: z.literal("voice_call_partial"), callId: z.string().uuid(), text: z.string().max(8000) }).strict(),
  requestBase.extend({ kind: z.literal("message_speech_prepared"), conversationId: id, model: z.enum(["omnivoice", "pocket"]) }).strict(),
  requestBase.extend({ kind: z.literal("ensure_message_speech_voice"), conversationId: id, model: z.enum(["omnivoice", "pocket"]), install: z.boolean() }).strict(),
  requestBase.extend({ kind: z.literal("message_speech_voice_status"), conversationId: id, model: z.enum(["omnivoice", "pocket"]), status: messageSpeechVoiceStatusSchema }).strict(),
  messageSpeechRequestSchema.extend({ kind: z.literal("request_message_speech") }),
  messageSpeechRequestSchema.extend({ kind: z.literal("message_speech_sent"), audio: messageSpeechAudioSchema }),
  messageSpeechRequestSchema.extend({ kind: z.literal("message_speech_streamed") }),
  z.object({ kind: z.literal("cancel_message_speech"), requestId: id, conversationId: id }).strict(),
  requestBase.extend({ kind: z.literal("request_host_maintenance"), request: hostMaintenanceRequestSchema }).strict(),
  requestBase.extend({ kind: z.literal("host_maintenance_result"), result: hostMaintenanceResultSchema }).strict(),
  requestBase.extend({ kind: z.literal("sync_device_state"), state: deviceStateSnapshotSchema, releaseHost: z.boolean().default(false) }).strict(),
  requestBase.extend({ kind: z.literal("device_state_result"), state: deviceStateSnapshotSchema, released: z.boolean() }).strict(),
  requestBase.extend({
    kind: z.literal("request_memory"),
    conversationId: id,
    request: readOnlyMemoryControlRequestSchema,
  }).strict(),
  // Browser warm history: newest N flat turns only (not full replica sync).
  z.object({
    kind: z.literal("request_recent_history"),
    requestId: id,
    conversationId: id,
    maxItems: z.number().int().min(1).max(80),
  }).strict(),
  z.object({
    kind: z.literal("recent_history"),
    requestId: id,
    conversationId: id,
    messages: z.array(z.object({
      messageId: id,
      nodeId: id,
      role: z.enum(["user", "assistant", "system"]),
      text: z.string().max(256 * 1024),
      status: z.enum(["queued", "streaming", "final", "cancelled", "error"]),
      createdAt: isoDate,
      displayOrdinal: z.number().int().positive(),
      runId: id.nullable(),
      authorDeviceId: id.nullable(),
      authorDeviceName: z.string().max(256).nullable(),
      executorDeviceId: id.nullable(),
      executorDeviceName: z.string().max(256).nullable(),
    }).strict()).max(80),
  }).strict(),
  requestBase.extend({
    kind: z.literal("subscribe_conversation"),
    conversationId: id,
  }).strict(),
  requestBase.extend({
    kind: z.literal("unsubscribe_conversation"),
    conversationId: id,
  }).strict(),
  z.object({
    kind: z.literal("mutation_ack"),
    ackId: id,
    commandId: id,
    conversationId: id,
    action: z.enum([
      "run.cancelled",
      "approval.applied",
    ]),
    subjectDigest: digest,
    acknowledgedAt: isoDate,
  }).strict(),
  z.object({
    kind: z.literal("memory_result"),
    requestId: id,
    conversationId: id,
    result: memoryControlResultSchema,
  }).strict(),
  z.object({
    kind: z.literal("stream_delta"),
    conversationId: id,
    runId: id,
    messageId: id,
    streamSequence: z.number().int().nonnegative(),
    deltaKind: z.enum(["text", "reasoning", "tool", "source", "status"]),
    text: boundedText.nullable(),
    part: canonicalConversationPartSchema.nullable(),
    emittedAt: isoDate,
  }).strict(),
  z.object({
    kind: z.literal("workspace_error"),
    requestId: id.nullable(),
    commandId: id.nullable(),
    conversationId: id.nullable(),
    code: z.enum([
      "upgrade_required",
      "invalid_request",
      "unauthorized",
      "not_found",
      "conflict",
      "assistant_busy",
      "stale_head",
      "revoked",
      "stale_host_epoch",
      "cursor_gap",
      "snapshot_required",
      "subscription_reset_required",
      "rate_limited",
      "storage_full",
      "internal_error",
    ]),
    message: z.string().trim().min(1).max(2048),
    retryable: z.boolean(),
    emittedAt: isoDate,
  }).strict(),
] as const;

export const conversationWorkspacePayloadSchema = z.discriminatedUnion(
  "kind",
  workspacePayloadSchemas,
);

export const conversationWorkspaceEnvelopeSchema = z.object({
  protocolVersion: z.enum([ASSISTANT_CONVERSATION_WORKSPACE_PROTOCOL_VERSION, ASSISTANT_REPLICATION_PROTOCOL_VERSION]),
  envelopeId: id,
  senderDeviceId: id,
  targetDeviceId: id,
  pairingEpoch: id,
  hostEpoch: id,
  issuedAt: isoDate,
  payloadDigest: digest,
  signature,
  payload: conversationWorkspacePayloadSchema,
}).strict();

export type ConversationCursor = z.infer<typeof conversationCursorSchema>;
export type ConversationRevision = z.infer<typeof conversationRevisionSchema>;
export type ConversationMessageOrdinal = z.infer<typeof conversationMessageOrdinalSchema>;
export type ConversationSummary = z.infer<typeof conversationSummarySchema>;
export type ConversationMember = z.infer<typeof conversationMemberSchema>;
export type CanonicalConversationPart = z.infer<typeof canonicalConversationPartSchema>;
export type CanonicalConversationMessage = z.infer<typeof canonicalConversationMessageSchema>;
export type ConversationRunSummary = z.infer<typeof conversationRunSummarySchema>;
export type ConversationApprovalSummary = z.infer<typeof conversationApprovalSummarySchema>;
export type CanonicalConversationChange = z.infer<typeof canonicalConversationChangeSchema>;
export type ConversationWorkspacePayload = z.infer<typeof conversationWorkspacePayloadSchema>;
export type ConversationWorkspaceEnvelope = z.infer<typeof conversationWorkspaceEnvelopeSchema>;
export type ConversationWorkspaceSnapshotItem = z.infer<
  typeof conversationWorkspaceSnapshotItemSchema
>;

export function compareConversationCursor(left: string, right: string): number {
  const normalizedLeft = normalizeOpaqueInteger(left);
  const normalizedRight = normalizeOpaqueInteger(right);
  if (normalizedLeft.length !== normalizedRight.length) {
    return normalizedLeft.length < normalizedRight.length ? -1 : 1;
  }
  return normalizedLeft === normalizedRight ? 0 : normalizedLeft < normalizedRight ? -1 : 1;
}

export async function conversationWorkspacePayloadDigest(
  payload: ConversationWorkspacePayload,
): Promise<string> {
  const canonical = conversationWorkspacePayloadSchema.parse(payload);
  const bytes = new TextEncoder().encode(canonicalJson(canonical));
  const hash = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return bytesToHex(new Uint8Array(hash));
}

export async function conversationWorkspaceValueDigest(value: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalJson(value));
  const hash = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return bytesToHex(new Uint8Array(hash));
}

export async function conversationWorkspaceSnapshotPageDigest(
  page: Omit<
    Extract<ConversationWorkspacePayload, { kind: "workspace_snapshot_page" }>,
    "kind" | "requestId" | "pageDigest"
  >,
): Promise<string> {
  return conversationWorkspaceValueDigest({
    projectionSchemaVersion: page.projectionSchemaVersion,
    snapshotId: page.snapshotId,
    snapshotCursor: page.snapshotCursor,
    capturedAt: page.capturedAt,
    expiresAt: page.expiresAt,
    pageIndex: page.pageIndex,
    pageCount: page.pageCount,
    previousPageDigest: page.previousPageDigest,
    items: page.items,
  });
}

export function canonicalConversationWorkspaceSigningPayload(
  envelope: Omit<ConversationWorkspaceEnvelope, "signature">,
): string {
  const parsed = conversationWorkspaceEnvelopeSchema
    .omit({ signature: true })
    .parse(envelope);
  return canonicalJson(parsed);
}

export async function signConversationWorkspaceEnvelope(
  identity: PairingIdentity,
  input: {
    targetDeviceId: string;
    pairingEpoch: string;
    hostEpoch: string;
    payload: ConversationWorkspacePayload;
    envelopeId?: string;
    issuedAt?: Date;
    replicatedApproval?: boolean;
  },
): Promise<ConversationWorkspaceEnvelope> {
  if (identity.deviceId.trim().length === 0) {
    throw new Error("Conversation envelope sender identity is required.");
  }
  const payload = conversationWorkspacePayloadSchema.parse(input.payload);
  const unsigned = conversationWorkspaceEnvelopeSchema.omit({ signature: true }).parse({
    protocolVersion: isReplicationPayload(payload) || (input.replicatedApproval && payload.kind === "decide_approval")
      ? ASSISTANT_REPLICATION_PROTOCOL_VERSION : ASSISTANT_CONVERSATION_WORKSPACE_PROTOCOL_VERSION,
    envelopeId: input.envelopeId ?? globalThis.crypto.randomUUID(),
    senderDeviceId: identity.deviceId,
    targetDeviceId: input.targetDeviceId,
    pairingEpoch: input.pairingEpoch,
    hostEpoch: input.hostEpoch,
    issuedAt: (input.issuedAt ?? new Date()).toISOString(),
    payloadDigest: await conversationWorkspacePayloadDigest(payload),
    payload,
  });
  const privateKey = await globalThis.crypto.subtle.importKey(
    "jwk",
    identity.privateKey,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  const signatureBytes = await globalThis.crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    privateKey,
    new TextEncoder().encode(canonicalConversationWorkspaceSigningPayload(unsigned)),
  );
  return conversationWorkspaceEnvelopeSchema.parse({
    ...unsigned,
    signature: encodeBase64Url(new Uint8Array(signatureBytes)),
  });
}

export async function verifyConversationWorkspaceEnvelope(
  input: ConversationWorkspaceEnvelope,
  publicKey: JsonWebKey,
  options: {
    expectedSenderDeviceId?: string;
    expectedTargetDeviceId?: string;
    expectedPairingEpoch?: string;
    expectedHostEpoch?: string;
    now?: Date;
    maxAgeMs?: number;
  } = {},
): Promise<ConversationWorkspaceEnvelope> {
  return verifyWorkspaceEnvelope(input, publicKey, options);
}

async function verifyWorkspaceEnvelope(
  input: unknown,
  publicKey: JsonWebKey,
  options: NonNullable<Parameters<typeof verifyConversationWorkspaceEnvelope>[2]>,
): Promise<ConversationWorkspaceEnvelope> {
  const envelope = conversationWorkspaceEnvelopeSchema.parse(input);
  if (
    options.expectedSenderDeviceId
    && envelope.senderDeviceId !== options.expectedSenderDeviceId
  ) {
    throw new Error("Conversation envelope sender does not match the admitted device.");
  }
  if (
    options.expectedTargetDeviceId
    && envelope.targetDeviceId !== options.expectedTargetDeviceId
  ) {
    throw new Error("Conversation envelope targets another device.");
  }
  if (
    options.expectedPairingEpoch
    && envelope.pairingEpoch !== options.expectedPairingEpoch
  ) {
    throw new Error("Conversation envelope pairing epoch is stale.");
  }
  if (
    options.expectedHostEpoch
    && envelope.hostEpoch !== options.expectedHostEpoch
  ) {
    throw new Error("Conversation envelope host epoch is stale.");
  }
  if ((isReplicationPayload(envelope.payload) && envelope.protocolVersion !== ASSISTANT_REPLICATION_PROTOCOL_VERSION)
    || (envelope.protocolVersion === ASSISTANT_REPLICATION_PROTOCOL_VERSION
      && !isReplicationPayload(envelope.payload) && envelope.payload.kind !== "decide_approval")) {
    throw new Error("Conversation envelope payload is invalid for its protocol version.");
  }
  const now = (options.now ?? new Date()).getTime();
  const issuedAt = Date.parse(envelope.issuedAt);
  const maxAgeMs = options.maxAgeMs ?? ASSISTANT_CONVERSATION_MAX_DURABLE_COMMAND_AGE_MS;
  if (
    !Number.isSafeInteger(maxAgeMs)
    || maxAgeMs < 0
    || issuedAt > now + 30_000
    || issuedAt < now - maxAgeMs
  ) {
    throw new Error("Conversation envelope timestamp is outside the accepted window.");
  }
  const expectedDigest = await conversationWorkspacePayloadDigest(envelope.payload);
  if (expectedDigest !== envelope.payloadDigest) {
    throw new Error("Conversation envelope payload digest is invalid.");
  }
  const key = await globalThis.crypto.subtle.importKey(
    "jwk",
    publicKey,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["verify"],
  );
  const { signature, ...unsigned } = envelope;
  const valid = await globalThis.crypto.subtle.verify(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    decodeBase64Url(signature),
    new TextEncoder().encode(canonicalJson(unsigned)),
  );
  if (!valid) throw new Error("Conversation envelope signature is invalid.");
  return envelope;
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    .join(",")}}`;
}

function normalizeOpaqueInteger(value: string): string {
  return opaqueInteger.parse(value);
}

function bytesToHex(bytes: Uint8Array): string {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function encodeBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function decodeBase64Url(value: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error("Invalid base64url signature.");
  const padded = value.replaceAll("-", "+").replaceAll("_", "/")
    + "=".repeat((4 - (value.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}
