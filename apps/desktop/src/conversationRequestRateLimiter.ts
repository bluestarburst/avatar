import type { ConversationWorkspacePayload } from "@assistant/core/conversation";

export type ConversationRequestClass =
  | "maintenance"
  | "mutation"
  | "speechChunk"
  | "speech"
  | "speechVoice"
  | "image"
  | "replication"
  | "stream"
  | "synchronization"
  | "subscription";

export interface ConversationRequestRatePolicy {
  capacity: number;
  refillTokensPerSecond: number;
}

export interface ConversationRequestRateLimiterOptions {
  nowMs?: () => number;
  policies?: Partial<Record<ConversationRequestClass, ConversationRequestRatePolicy>>;
  maxTrackedBuckets?: number;
  idleBucketTtlMs?: number;
}

type Bucket = {
  tokens: number;
  updatedAtMs: number;
  lastUsedAtMs: number;
};

const DEFAULT_POLICIES: Readonly<Record<
  ConversationRequestClass,
  ConversationRequestRatePolicy
>> = Object.freeze({
  // A short burst keeps the composer immediate while sustained automation is
  // bounded before it can create database or harness work.
  maintenance: Object.freeze({ capacity: 8, refillTokensPerSecond: 1 / 30 }),
  mutation: Object.freeze({ capacity: 30, refillTokensPerSecond: 0.5 }),
  speech: Object.freeze({ capacity: 4, refillTokensPerSecond: 1 / 10 }),
  // Voice setup status is polled while the host downloads; install starts once per model.
  speechVoice: Object.freeze({ capacity: 6, refillTokensPerSecond: 1 / 4 }),
  // Sentence audio remains bounded to 1,500 characters and two concurrent transfers.
  speechChunk: Object.freeze({ capacity: 12, refillTokensPerSecond: 1 }),
  image: Object.freeze({ capacity: 8, refillTokensPerSecond: 0.5 }),
  // Log catch-up needs headroom for large runs.
  replication: Object.freeze({ capacity: 300, refillTokensPerSecond: 20 }),
  // Live token/tool streaming from a settled peer executor is ephemeral and bursty.
  stream: Object.freeze({ capacity: 1000, refillTokensPerSecond: 120 }),
  synchronization: Object.freeze({ capacity: 300, refillTokensPerSecond: 20 }),
  subscription: Object.freeze({ capacity: 60, refillTokensPerSecond: 2 }),
});

const DEFAULT_MAX_TRACKED_BUCKETS = 4_096;
const DEFAULT_IDLE_BUCKET_TTL_MS = 60 * 60 * 1_000;

/**
 * Product-request policy only. OpenRTC remains the owner of admission,
 * protected carriage, readiness, retry, and connection lifecycle.
 */
export class ConversationRequestRateLimiter {
  private readonly nowMs: () => number;
  private readonly policies: Readonly<Record<
    ConversationRequestClass,
    ConversationRequestRatePolicy
  >>;
  private readonly maxTrackedBuckets: number;
  private readonly idleBucketTtlMs: number;
  private readonly buckets = new Map<string, Bucket>();

  constructor(options: ConversationRequestRateLimiterOptions = {}) {
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.policies = {
      maintenance: validatePolicy(options.policies?.maintenance ?? DEFAULT_POLICIES.maintenance),
      mutation: validatePolicy(options.policies?.mutation ?? DEFAULT_POLICIES.mutation),
      speech: validatePolicy(options.policies?.speech ?? DEFAULT_POLICIES.speech),
      speechVoice: validatePolicy(options.policies?.speechVoice ?? DEFAULT_POLICIES.speechVoice),
      speechChunk: validatePolicy(options.policies?.speechChunk ?? DEFAULT_POLICIES.speechChunk),
      image: validatePolicy(options.policies?.image ?? DEFAULT_POLICIES.image),
      replication: validatePolicy(options.policies?.replication ?? DEFAULT_POLICIES.replication),
      stream: validatePolicy(options.policies?.stream ?? DEFAULT_POLICIES.stream),
      synchronization: validatePolicy(
        options.policies?.synchronization ?? DEFAULT_POLICIES.synchronization,
      ),
      subscription: validatePolicy(
        options.policies?.subscription ?? DEFAULT_POLICIES.subscription,
      ),
    };
    this.maxTrackedBuckets = boundedInteger(
      options.maxTrackedBuckets ?? DEFAULT_MAX_TRACKED_BUCKETS,
      1,
      100_000,
      "maximum tracked request buckets",
    );
    this.idleBucketTtlMs = boundedInteger(
      options.idleBucketTtlMs ?? DEFAULT_IDLE_BUCKET_TTL_MS,
      1_000,
      24 * 60 * 60 * 1_000,
      "request bucket idle TTL",
    );
  }

  consume(deviceId: string, payload: ConversationWorkspacePayload): void {
    const normalizedDeviceId = deviceId.trim();
    if (!normalizedDeviceId || normalizedDeviceId.length > 128) {
      throw new Error("Conversation request device identity is invalid.");
    }
    const requestClass = conversationRequestClass(payload);
    const policy = this.policies[requestClass];
    const nowMs = this.nowMs();
    if (!Number.isSafeInteger(nowMs) || nowMs < 0) {
      throw new Error("Conversation request policy clock is invalid.");
    }
    this.prune(nowMs);
    const key = `${normalizedDeviceId}\u0000${requestClass}`;
    const existing = this.buckets.get(key);
    const elapsedMs = existing ? Math.max(0, nowMs - existing.updatedAtMs) : 0;
    const available = existing
      ? Math.min(
          policy.capacity,
          existing.tokens + elapsedMs * policy.refillTokensPerSecond / 1_000,
        )
      : policy.capacity;
    if (available < 1) {
      const retryAfterMs = Math.max(
        1,
        Math.ceil((1 - available) / policy.refillTokensPerSecond * 1_000),
      );
      if (existing) {
        existing.tokens = available;
        existing.updatedAtMs = nowMs;
        existing.lastUsedAtMs = nowMs;
      }
      throw new ConversationRequestRateLimitError(requestClass, retryAfterMs);
    }
    this.buckets.set(key, {
      tokens: available - 1,
      updatedAtMs: nowMs,
      lastUsedAtMs: nowMs,
    });
    this.pruneToBound();
  }

  private prune(nowMs: number): void {
    const cutoff = nowMs - this.idleBucketTtlMs;
    for (const [key, bucket] of this.buckets) {
      if (bucket.lastUsedAtMs <= cutoff) this.buckets.delete(key);
    }
  }

  private pruneToBound(): void {
    if (this.buckets.size <= this.maxTrackedBuckets) return;
    const oldest = [...this.buckets.entries()]
      .sort((left, right) =>
        left[1].lastUsedAtMs - right[1].lastUsedAtMs
        || left[0].localeCompare(right[0])
      );
    for (const [key] of oldest.slice(0, this.buckets.size - this.maxTrackedBuckets)) {
      this.buckets.delete(key);
    }
  }
}

export class ConversationRequestRateLimitError extends Error {
  readonly code = "rate_limited" as const;

  constructor(
    readonly requestClass: ConversationRequestClass,
    readonly retryAfterMs: number,
  ) {
    super("Conversation requests are temporarily limited.");
    this.name = "ConversationRequestRateLimitError";
  }
}

export function conversationRequestClass(
  payload: ConversationWorkspacePayload,
): ConversationRequestClass {
  switch (payload.kind) {
    case "request_host_maintenance":
      return "maintenance";
    case "turn_propose":
    case "cancel_run":
    case "decide_approval":
      return "mutation";
    case "request_message_speech":
      return payload.range ? "speechChunk" : "speech";
    case "prepare_message_speech":
      return "speech";
    case "ensure_message_speech_voice":
      return "speechVoice";
    case "request_tool_result_image":
    case "request_markdown_report":
      return "image";
    case "subscribe_conversation":
    case "unsubscribe_conversation":
      return "subscription";
    case "stream_delta":
      return "stream";
    case "replica_heads":
    case "replica_entries_request":
    case "replica_entries_page":
    case "replica_entries_applied":
    case "turn_accepted":
    case "turn_stale_heads":
    case "turn_rejected":
      return "replication";
    default:
      return "synchronization";
  }
}

function validatePolicy(
  policy: ConversationRequestRatePolicy,
): ConversationRequestRatePolicy {
  if (
    !Number.isSafeInteger(policy.capacity)
    || policy.capacity < 1
    || policy.capacity > 100_000
    || !Number.isFinite(policy.refillTokensPerSecond)
    || policy.refillTokensPerSecond <= 0
    || policy.refillTokensPerSecond > 100_000
  ) {
    throw new Error("Conversation request rate policy is invalid.");
  }
  return { ...policy };
}

function boundedInteger(
  value: number,
  minimum: number,
  maximum: number,
  label: string,
): number {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${label} is invalid.`);
  }
  return value;
}
