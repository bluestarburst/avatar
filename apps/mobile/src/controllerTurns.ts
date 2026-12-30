import {
  HistoryReplication,
  type ConversationWorkspaceEnvelope,
  type DeviceSigningIdentity,
  type ReplicationPeer,
  type SequencedTurnIntent,
} from "@assistant/core/conversation";

type TurnSubmission = Parameters<HistoryReplication["submitTurn"]>[0];

/** How long the computer has to accept a prompt before the browser says it did not. */
const ACCEPT_TIMEOUT_MS = 30_000;

export interface ControllerTurnsOptions {
  identity: DeviceSigningIdentity;
  /** The signed-in account, which names the workspace every device of it shares. */
  accountId: string;
  /** The computer that accepted this browser's enrollment. */
  host: ReplicationPeer;
  /** Whether OpenRTC has a settled route to that computer now. */
  connected(): boolean;
  send(envelope: ConversationWorkspaceEnvelope): Promise<void>;
  /** A thread changed on the computer, so what this browser shows of it is out of date. */
  threadChanged(conversationId: string): void;
}

/** The id the native store derives from an account (`account_workspace_id` in replica_store.rs). */
export async function accountWorkspaceId(accountId: string): Promise<string> {
  const input = new TextEncoder().encode(`assistant.account-workspace/1\n${accountId}`);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", input));
  return `aw-${Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("").slice(0, 32)}`;
}

/**
 * Prompts from a browser, which keeps no replica. A prompt is the same signed
 * turn a phone proposes, and the computer writes it to its own log. The browser
 * does not know the thread's heads, so it takes them from the computer's reply.
 * Nothing is kept for later: a prompt is accepted now, or it was not sent.
 */
export class ControllerTurns {
  private readonly intents = new Map<string, SequencedTurnIntent>();
  private readonly waiting = new Map<string, { resolve(): void; reject(error: Error): void }>();
  private readonly heads = new Map<string, string>();

  private constructor(
    private readonly options: ControllerTurnsOptions,
    private readonly replication: HistoryReplication,
  ) {}

  static async open(options: ControllerTurnsOptions): Promise<ControllerTurns> {
    const peer = (deviceId: string) => deviceId === options.host.deviceId && options.connected() ? options.host : undefined;
    let turns: ControllerTurns;
    const replication = new HistoryReplication({
      identity: options.identity,
      store: {
        accountWorkspaceId: await accountWorkspaceId(options.accountId),
        readFrontier: async () => [],
        exportMissing: async () => ({ entries: [], complete: true }),
        ingestBatch: async () => { throw new Error("A browser keeps no replica."); },
      },
      settledPeer: peer,
      settledDeviceIds: () => peer(options.host.deviceId) ? [options.host.deviceId] : [],
      send: options.send,
      turns: {
        outbox: {
          read: async turnId => turns.intents.get(turnId),
          replace: async (previous, next) => {
            const { turnId } = next.proposal;
            if (turns.intents.get(turnId) !== previous) return false;
            turns.intents.set(turnId, next);
            if (next.rejected) turns.settle(turnId, new Error("The computer did not accept this message."));
            return true;
          },
          accept: async previous => turns.settle(previous.proposal.turnId),
          // The computer's own heads are in its log by definition.
          hasSpineNodes: async () => true,
        },
      },
    });
    turns = new ControllerTurns(options, replication);
    return turns;
  }

  serves(host: ReplicationPeer): boolean {
    return this.options.host.deviceId === host.deviceId && this.options.host.pairingEpoch === host.pairingEpoch;
  }

  /** Resolves once the prompt is in the computer's log. */
  async submit(input: Omit<TurnSubmission, "turn"> & { turn: Omit<TurnSubmission["turn"], "parents"> }): Promise<void> {
    if (!this.options.connected()) throw new Error("Connect to your computer before sending.");
    const { nodeId, conversationId } = input.turn;
    const accepted = new Promise<void>((resolve, reject) => this.waiting.set(nodeId, { resolve, reject }));
    const timer = setTimeout(() => this.settle(nodeId, new Error("The computer did not answer.")), ACCEPT_TIMEOUT_MS);
    try {
      await Promise.all([accepted, this.replication.submitTurn({
        ...input, turn: { ...input.turn, parents: [`genesis:${conversationId}`] },
      }).catch(error => { this.settle(nodeId, error instanceof Error ? error : new Error(String(error))); })]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** The route was replaced: a proposal or its answer may have been lost with the old one. */
  async routeReady(): Promise<void> {
    await Promise.all([...this.intents.keys()].map(turnId => this.replication.turns?.resume(turnId)));
  }

  async receive(envelope: ConversationWorkspaceEnvelope): Promise<void> {
    const { payload } = envelope;
    if (payload.kind === "turn_accepted" || payload.kind === "turn_stale_heads" || payload.kind === "turn_rejected") {
      await this.replication.receive(envelope);
      return;
    }
    // The computer advertises its log after every commit. This is only a cue to
    // ask for the newest messages; nothing in it is stored.
    if (payload.kind !== "replica_heads" || envelope.senderDeviceId !== this.options.host.deviceId) return;
    const changed = new Set<string>();
    for (const head of payload.streams) {
      if (!head.streamId.startsWith("thread:")) continue;
      const key = JSON.stringify([head.streamId, head.originDeviceId]);
      if (this.heads.get(key) === head.headDigest) continue;
      this.heads.set(key, head.headDigest);
      changed.add(head.streamId.slice("thread:".length));
    }
    for (const conversationId of changed) this.options.threadChanged(conversationId);
  }

  close(): void {
    for (const turnId of [...this.waiting.keys()]) this.settle(turnId, new Error("The computer was changed."));
  }

  private settle(turnId: string, error?: Error): void {
    this.intents.delete(turnId);
    const waiter = this.waiting.get(turnId);
    this.waiting.delete(turnId);
    if (error) waiter?.reject(error);
    else waiter?.resolve();
  }
}
