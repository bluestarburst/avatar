import type { HarnessAckEnvelope, HarnessCommandEnvelope, HarnessEventEnvelope, HarnessResultEnvelope } from "./protocol.js";

export interface HarnessOutboxEntry {
  message: HarnessCommandEnvelope;
  attemptCount: number;
  lastAttemptAt?: string;
}

export interface HarnessDeliveryRepository {
  enqueue(message: HarnessCommandEnvelope): Promise<void>;
  pending(targetDeviceId?: string): Promise<HarnessOutboxEntry[]>;
  recordAttempt(messageId: string, at: string): Promise<void>;
  discard(messageId: string, reason: "expired" | "revoked" | "cancelled", at: string): Promise<boolean>;
  acknowledge(ack: HarnessAckEnvelope): Promise<boolean>;
  result(commandId: string): Promise<HarnessResultEnvelope | undefined>;
  recordResult(result: HarnessResultEnvelope): Promise<"stored" | "duplicate">;
  /** Atomically persist before an external effect; claims never expire automatically. */
  claimExecution(key: string): Promise<boolean>;
}

export interface HarnessEventRepository {
  nextEventPosition(): Promise<{ sequence: number; cursor: string }>;
  appendEvent(event: HarnessEventEnvelope): Promise<"stored" | "duplicate">;
  eventsAfter(targetDeviceId: string, cursor?: string): Promise<HarnessEventEnvelope[]>;
}

export function isActionBoundHarnessAck(command: HarnessCommandEnvelope, ack: HarnessAckEnvelope): boolean {
  return ack.targetDeviceId === command.senderDeviceId
    && ack.senderDeviceId === command.targetDeviceId
    && ack.harnessId === command.harnessId
    && ack.authorityEpoch === command.authorityEpoch
    && ack.ackedMessageId === command.messageId
    && ack.commandId === command.command.commandId
    && ack.action === command.command.action;
}

export class InMemoryHarnessDeliveryRepository implements HarnessDeliveryRepository, HarnessEventRepository {
  private readonly outbox = new Map<string, HarnessOutboxEntry>();
  private readonly deadLetters = new Map<string, { reason: string; discardedAt: string }>();
  private readonly executions = new Set<string>();
  private readonly results = new Map<string, HarnessResultEnvelope>();
  private readonly events = new Map<string, HarnessEventEnvelope>();
  private eventSequence = 0;

  async enqueue(message: HarnessCommandEnvelope): Promise<void> {
    if (!this.outbox.has(message.messageId)) this.outbox.set(message.messageId, { message, attemptCount: 0 });
  }

  async pending(targetDeviceId?: string): Promise<HarnessOutboxEntry[]> {
    return [...this.outbox.values()]
      .filter((entry) => !targetDeviceId || entry.message.targetDeviceId === targetDeviceId)
      .map((entry) => ({ ...entry, message: structuredClone(entry.message) }));
  }

  async recordAttempt(messageId: string, at: string): Promise<void> {
    const entry = this.outbox.get(messageId);
    if (!entry) throw new Error("Unknown harness outbox message.");
    entry.attemptCount += 1;
    entry.lastAttemptAt = at;
  }

  async discard(messageId: string, reason: "expired" | "revoked" | "cancelled", at: string): Promise<boolean> {
    if (!this.outbox.delete(messageId)) return false;
    this.deadLetters.set(messageId, { reason, discardedAt: at });
    return true;
  }

  async acknowledge(ack: HarnessAckEnvelope): Promise<boolean> {
    const entry = this.outbox.get(ack.ackedMessageId);
    if (!entry || !isActionBoundHarnessAck(entry.message, ack)) return false;
    this.outbox.delete(entry.message.messageId);
    return true;
  }

  async result(commandId: string): Promise<HarnessResultEnvelope | undefined> {
    const result = this.results.get(commandId);
    return result ? structuredClone(result) : undefined;
  }

  async claimExecution(key: string): Promise<boolean> {
    if (this.executions.has(key)) return false;
    this.executions.add(key);
    return true;
  }

  async recordResult(result: HarnessResultEnvelope): Promise<"stored" | "duplicate"> {
    if (this.results.has(result.commandId)) return "duplicate";
    this.results.set(result.commandId, structuredClone(result));
    return "stored";
  }

  async nextEventPosition(): Promise<{ sequence: number; cursor: string }> {
    this.eventSequence += 1;
    return { sequence: this.eventSequence, cursor: `event:${this.eventSequence}` };
  }

  async appendEvent(event: HarnessEventEnvelope): Promise<"stored" | "duplicate"> {
    if (this.events.has(event.eventId)) return "duplicate";
    this.events.set(event.eventId, structuredClone(event));
    return "stored";
  }

  async eventsAfter(targetDeviceId: string, cursor?: string): Promise<HarnessEventEnvelope[]> {
    const after = cursor?.startsWith("event:") ? Number.parseInt(cursor.slice(6), 10) : 0;
    return [...this.events.values()]
      .filter((event) => event.targetDeviceId === targetDeviceId && event.sequence > (Number.isFinite(after) ? after : 0))
      .sort((left, right) => left.sequence - right.sequence)
      .map((event) => structuredClone(event));
  }
}
