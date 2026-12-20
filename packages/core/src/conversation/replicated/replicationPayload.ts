import { z } from "zod";
import {
  isReplicaStreamId,
  type ReplicaEntriesAppliedPayload, type ReplicaEntriesPagePayload, type ReplicaEntriesRequestPayload,
  type ReplicaHeadsPayload, type ReplicaLogEntry, type ReplicaStreamId,
} from "../replicatedHistoryContract.js";

export const replicaPageEntries = 250;
export const replicaPageBytes = 256 * 1024;
export const replicaHeadsPerPage = 1000;
const id = z.string().min(1).max(128);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const seq = z.string().regex(/^[1-9][0-9]{0,19}$/).refine(value => BigInt(value) <= 18446744073709551615n);
const streamId = z.custom<ReplicaStreamId>(isReplicaStreamId);
const address = { streamId, originDeviceId: id };
const entry = z.object({
  contract: z.literal("assistant.replica-entry/1"),
  accountWorkspaceId: id,
  ...address,
  originSeq: seq,
  prevDigest: digest.nullable(),
  hlc: z.object({
    wallMs: z.number().int().nonnegative(),
    counter: z.number().int().min(0).max(65535),
    deviceId: id,
  }).strict(),
  // The durable store owns the event schema and signature verification.
  event: z.custom<ReplicaLogEntry["event"]>(value => value !== null && typeof value === "object"
    && "kind" in value && typeof value.kind === "string"),
  signature: z.string().regex(/^[A-Za-z0-9_-]{32,2048}$/),
}).strict();

export const replicationPayloadSchemas = [
  z.object({
    kind: z.literal("replica_heads"),
    requestId: id,
    accountWorkspaceId: id,
    streams: z.array(z.object({ ...address, headSeq: seq, headDigest: digest }).strict()).max(replicaHeadsPerPage),
    pageToken: id.nullable(),
  }).strict() satisfies z.ZodType<ReplicaHeadsPayload>,
  z.object({
    kind: z.literal("replica_entries_request"),
    requestId: id,
    ...address,
    fromSeq: seq,
    maxEntries: z.number().int().min(1).max(replicaPageEntries),
    maxBytes: z.number().int().min(1).max(replicaPageBytes),
  }).strict() satisfies z.ZodType<ReplicaEntriesRequestPayload>,
  z.object({
    kind: z.literal("replica_entries_page"),
    requestId: id,
    entries: z.array(entry).max(replicaPageEntries),
    complete: z.boolean(),
  }).strict() satisfies z.ZodType<ReplicaEntriesPagePayload>,
  z.object({
    kind: z.literal("replica_entries_applied"),
    requestId: id,
    ...address,
    appliedThroughSeq: z.union([seq, z.literal("0")]),
    appliedThroughDigest: digest,
    outcome: z.enum(["applied", "pending_parents", "rejected"]),
    rejection: z.enum(["bad_signature", "unknown_origin", "revoked_cut", "chain_mismatch",
      "equivocation", "not_member", "schema"]).optional(),
  }).strict(),
] as const;

export type ReplicationPayload = ReplicaHeadsPayload | ReplicaEntriesRequestPayload
  | ReplicaEntriesPagePayload | ReplicaEntriesAppliedPayload;
export type TurnReplicationPayload = z.infer<(typeof turnReplicationPayloadSchemas)[number]>;

export function isReplicationPayload(payload: { kind: string }): payload is ReplicationPayload | TurnReplicationPayload {
  return payload.kind === "replica_heads" || payload.kind === "replica_entries_request"
    || payload.kind === "replica_entries_page" || payload.kind === "replica_entries_applied"
    || payload.kind === "turn_propose" || payload.kind === "turn_accepted"
    || payload.kind === "turn_stale_heads" || payload.kind === "turn_rejected";
}

const heads = z.array(id).min(1).max(1000).refine(value => new Set(value).size === value.length);
const turn = z.object({
  kind: z.literal("turn"),
  conversationId: id,
  nodeId: id,
  parents: heads,
  authorDeviceId: id,
  role: z.literal("user"),
  authoredHlc: entry.shape.hlc,
  executorDeviceId: id,
  runId: id,
  expectedExecutorEpoch: id.nullable(),
  text: z.string().min(1).max(256 * 1024),
  admission: z.literal("sequenced"),
  authorSignature: entry.shape.signature,
}).strict();

export const turnReplicationPayloadSchemas = [
  z.object({
    kind: z.literal("turn_propose"),
    turnId: id,
    conversationId: id,
    expectedHeads: heads,
    turn,
  }).strict(),
  z.object({
    kind: z.literal("turn_accepted"),
    turnId: id,
    entry: z.object({ ...address, originSeq: seq, digest }).strict(),
  }).strict(),
  z.object({
    kind: z.literal("turn_stale_heads"),
    turnId: id,
    currentHeads: heads,
  }).strict(),
  z.object({
    kind: z.literal("turn_rejected"),
    turnId: id,
    code: z.enum(["not_member", "not_executor", "invalid"]),
  }).strict(),
] as const;
