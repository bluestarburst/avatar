import {
  canonicalJson, signConversationWorkspaceEnvelope, verifyConversationWorkspaceEnvelope,
  type ConversationWorkspaceEnvelope,
} from "../workspaceProtocol.js";
import type { PairingIdentity } from "../deviceIdentity.js";
import {
  writerDeviceId,
  type ReplicaEntriesPagePayload, type ReplicaEntriesRequestPayload, type ReplicaHeadsPayload, type ReplicaLogEntry, type TurnEvent,
} from "../replicatedHistoryContract.js";
import {
  isReplicationPayload, replicaHeadsPerPage, replicaPageBytes, replicaPageEntries,
  type ReplicationPayload, type TurnReplicationPayload,
} from "./replicationPayload.js";
import { SequencedTurnDelivery, verifyTurnProposal, type SequencedTurnOutbox, type SequencedTurnBody } from "./replicatedTurn.js";
import type { ReplicaHead, ReplicationStore } from "./replicationStore.js";
import { isRetiredStream } from "../profileLifecycle.js";

export type { ReplicaHead, ReplicaIngestResult, ReplicationStore } from "./replicationStore.js";
export { isReplicationPayload } from "./replicationPayload.js";

export interface ReplicationPeer {
  deviceId: string;
  signingPublicKey: JsonWebKey;
  pairingEpoch: string;
}

export interface HistoryReplicationOptions {
  identity: PairingIdentity;
  store: ReplicationStore;
  /** Read the current protected route and roster admission from their owners. */
  settledPeer(deviceId: string): ReplicationPeer | undefined;
  settledDeviceIds(): readonly string[];
  /**
   * False for a controller (phone or browser): it reads history through its
   * enrolled host and never streams a conversation open on a peer desktop.
   */
  streamsConversations?(deviceId: string): boolean;
  /** Send on an already-settled route and resolve on local SDK acceptance. */
  send(envelope: ConversationWorkspaceEnvelope): Promise<void>;
  consume?(deviceId: string, payload: ReplicationPayload | TurnReplicationPayload): void;
  turns?: {
    outbox?: SequencedTurnOutbox;
    appendOffline?(turn: TurnEvent): Promise<void>;
    /** Verify membership and compare heads in the same transaction that appends the turn. */
    accept?(proposal: import("./replicatedTurn.js").SequencedTurnProposal): Promise<import("../replicatedHistoryContract.js").TurnProposeResultPayload>;
    /** Enumerate durable, unacknowledged proposals when parents arrive or a route is ready. */
    pendingTurnIds?(executorDeviceId: string): Promise<readonly string[]>;
  };
  onRejection?(code: string): void;
}

interface Pull {
  request: ReplicaEntriesRequestPayload;
  target: ReplicaHead;
  /** The local head when this pull was sent. */
  have: bigint;
  /** Reading the origin's log again from the start, to find where it forked. */
  rescan: boolean;
  applying?: boolean;
}

interface PeerWork {
  advertisementId?: string;
  targets: Map<string, ReplicaHead>;
  pendingOwnForks?: Map<string, ReplicaHead>;
  pull?: Pull;
  rejected: Map<string, string>;
  notifiedFork?: boolean;
}

const zeroDigest = "0".repeat(64);
const encoder = new TextEncoder();
const replicaEntryBytes = 1024 * 1024;

function streamKey(head: Pick<ReplicaHead, "streamId" | "originDeviceId">): string {
  return JSON.stringify([head.streamId, head.originDeviceId]);
}

function fitsPageBytes(entries: readonly ReplicaLogEntry[], maxBytes: number): boolean {
  const [entry] = entries;
  if (entries.length === 1 && entry) {
    // The durable log measures the entry before adding its signature.
    const { signature: _signature, ...unsigned } = entry;
    return encoder.encode(canonicalJson(unsigned)).byteLength <= replicaEntryBytes;
  }
  return encoder.encode(canonicalJson(entries)).byteLength <= maxBytes;
}

function matchesPage(
  page: readonly ReplicaLogEntry[],
  request: ReplicaEntriesRequestPayload,
  workspaceId: string,
  allowEquivocationProof = false,
): boolean {
  if (page.length > request.maxEntries || !fitsPageBytes(page, request.maxBytes)) return false;
  const start = BigInt(request.fromSeq);
  let expected = start;
  let sawDuplicateAtTail = false;
  for (let index = 0; index < page.length; index++) {
    const entry = page[index]!;
    if (entry.accountWorkspaceId !== workspaceId
      || entry.streamId !== request.streamId
      || entry.originDeviceId !== request.originDeviceId) {
      return false;
    }
    const seq = BigInt(entry.originSeq);
    if (!allowEquivocationProof) {
      if (seq !== start + BigInt(index)) return false;
      continue;
    }
    if (index === 0) {
      if (seq !== start) return false;
      expected = start;
    } else if (seq === expected + 1n && !sawDuplicateAtTail) {
      expected = seq;
    } else if (seq === expected) {
      // Conflicting signed entries at the equivocation sequence.
      sawDuplicateAtTail = true;
    } else {
      return false;
    }
  }
  return true;
}

/**
 * Application anti-entropy on an existing protected channel. Peer work records
 * correlate payloads only. Readiness stays with the supplied OpenRTC observer.
 */
export class HistoryReplication {
  private readonly work = new Map<string, PeerWork>();
  private readonly advertising = new Map<string, Promise<void>>();

  readonly turns?: SequencedTurnDelivery;

  constructor(private readonly options: HistoryReplicationOptions) {
    if (options.turns?.outbox) {
      this.turns = new SequencedTurnDelivery(options.identity, options.turns.outbox,
        (deviceId, proposal) => this.send(deviceId, proposal));
    }
  }

  private async resumeTurns(deviceId: string): Promise<void> {
    if (!this.turns || !this.options.turns?.pendingTurnIds) return;
    for (const turnId of await this.options.turns.pendingTurnIds(deviceId)) {
      await this.turns.resume(turnId);
    }
  }

  async peerReady(deviceId: string): Promise<void> {
    const previous = this.work.get(deviceId);
    if (previous) this.work.set(deviceId, { targets: new Map(), rejected: previous.rejected });
    await this.advertise(deviceId);
    await this.resumeTurns(deviceId);
  }

  async localCommitted(exceptDeviceId?: string): Promise<void> {
    const devices = this.options.settledDeviceIds();
    await Promise.allSettled(devices.filter(id => id !== exceptDeviceId).map(id => this.advertise(id)));
  }

  /**
   * Write a turn to any thread, including an agent's main thread. The named executor sequences it when its route is settled. Otherwise
   * the turn is written locally, at any time, and diverges rather than waits.
   */
  async submitTurn(input: {
    turn: Omit<SequencedTurnBody, "executorDeviceId">;
    executorDeviceId: string;
  }): Promise<"sequenced" | "offline"> {
    const turn = { ...input.turn, executorDeviceId: input.executorDeviceId };
    if (this.options.settledPeer(turn.executorDeviceId)) {
      if (!this.turns) throw new Error("Replicated turn delivery is unavailable.");
      await this.turns.propose(turn);
      return "sequenced";
    }
    if (!this.options.turns?.appendOffline) throw new Error("Offline history is unavailable.");
    if (turn.authorDeviceId !== this.options.identity.deviceId
      || turn.authoredHlc.deviceId !== this.options.identity.deviceId) {
      throw new Error("An offline turn must be authored locally.");
    }
    await this.options.turns.appendOffline({ ...turn, admission: "offline" });
    await this.localCommitted();
    return "offline";
  }

  hasSettledPeer(deviceId: string): boolean {
    return Boolean(this.options.settledPeer(deviceId));
  }

  async sendApproval(envelope: ConversationWorkspaceEnvelope): Promise<void> {
    if (envelope.payload.kind !== "decide_approval" || !this.options.settledPeer(envelope.targetDeviceId)) {
      throw new Error("Connect to the executor to decide this approval.");
    }
    await this.options.send(envelope);
  }

  async receive(input: ConversationWorkspaceEnvelope): Promise<boolean> {
    if (!isReplicationPayload(input.payload)) return false;
    if (input.payload.kind === "replica_entries_page"
      && !fitsPageBytes(input.payload.entries, replicaPageBytes)) {
      throw new Error("Replication page exceeds its byte limit.");
    }
    const peer = this.options.settledPeer(input.senderDeviceId);
    if (!peer) throw new Error("Replication peer is unavailable.");
    const envelope = await verifyConversationWorkspaceEnvelope(input, peer.signingPublicKey, {
      expectedSenderDeviceId: peer.deviceId,
      expectedTargetDeviceId: this.options.identity.deviceId,
      expectedPairingEpoch: peer.pairingEpoch,
      expectedHostEpoch: this.options.store.accountWorkspaceId,
      maxAgeMs: 5 * 60 * 1000,
    });
    if (this.options.settledPeer(peer.deviceId)?.pairingEpoch !== peer.pairingEpoch) {
      throw new Error("Replication peer is no longer admitted.");
    }
    const payload = envelope.payload;
    if (!isReplicationPayload(payload)) throw new Error("Invalid replication payload.");
    this.options.consume?.(peer.deviceId, payload);
    switch (payload.kind) {
      case "turn_propose": {
        if (!this.options.turns?.accept) break;
        if (payload.turn.executorDeviceId !== this.options.identity.deviceId
          || !await verifyTurnProposal(payload, peer.deviceId, peer.signingPublicKey)) {
          await this.send(peer.deviceId, { kind: "turn_rejected", turnId: payload.turnId, code: "invalid" });
          break;
        }
        const result = await this.options.turns.accept(payload);
        if (result.kind === "turn_accepted") await this.localCommitted();
        await this.send(peer.deviceId, result);
        if (result.kind === "turn_stale_heads") await this.advertise(peer.deviceId);
        break;
      }
      case "turn_stale_heads":
      case "turn_accepted":
      case "turn_rejected":
        await this.turns?.receive(peer.deviceId, payload);
        break;
      case "replica_heads":
        await this.receiveHeads(peer.deviceId, payload);
        break;
      case "replica_entries_request":
        await this.serve(peer.deviceId, payload);
        break;
      case "replica_entries_page":
        await this.apply(peer.deviceId, payload);
        break;
      case "replica_entries_applied":
        // If a peer reports equivocation on this device's own log, pull the
        // signed proof so this device verifies it locally and recovers.
        if (writerDeviceId(payload.originDeviceId) === this.options.identity.deviceId
          && payload.outcome === "rejected"
          && payload.rejection === "equivocation") {
          await this.receiveOwnForkNotice(peer.deviceId, payload, payload.appliedThroughSeq, payload.appliedThroughDigest);
        }
        break;
    }
    return true;
  }

  private async advertise(deviceId: string, reply = false): Promise<void> {
    const previous = this.advertising.get(deviceId);
    const next = (previous?.catch(() => undefined) ?? Promise.resolve())
      .then(() => this.sendFrontier(deviceId, reply));
    this.advertising.set(deviceId, next);
    try {
      await next;
    } finally {
      if (this.advertising.get(deviceId) === next) this.advertising.delete(deviceId);
    }
  }

  private async sendFrontier(deviceId: string, reply: boolean): Promise<void> {
    if (!this.options.settledPeer(deviceId)) return;
    const frontier = [...await this.options.store.readFrontier(deviceId)];
    // Roster updates precede conversation pages so relayed origin keys can
    // be established before receiving a conversation stream.
    frontier.sort((left, right) => Number(right.streamId === "account") - Number(left.streamId === "account"));
    const requestId = (reply ? "reply:" : "heads:") + crypto.randomUUID();
    for (let start = 0; start < Math.max(1, frontier.length); start += replicaHeadsPerPage) {
      const next = start + replicaHeadsPerPage;
      await this.send(deviceId, {
        kind: "replica_heads", requestId,
        accountWorkspaceId: this.options.store.accountWorkspaceId,
        streams: frontier.slice(start, next),
        pageToken: next < frontier.length ? String(next) : null,
      });
    }
  }

  private async receiveHeads(deviceId: string, heads: ReplicaHeadsPayload): Promise<void> {
    if (heads.accountWorkspaceId !== this.options.store.accountWorkspaceId) return;
    let work = this.work.get(deviceId);
    if (!work) {
      work = { targets: new Map(), rejected: new Map() };
      this.work.set(deviceId, work);
    }
    if (work.advertisementId !== heads.requestId) {
      work.advertisementId = heads.requestId;
      work.targets.clear();
      work.pull = undefined;
    }
    for (const head of heads.streams) {
      work.targets.set(streamKey(head), head);
    }
    if (heads.pageToken === null && !heads.requestId.startsWith("reply:")) {
      await this.advertise(deviceId, true);
    }
    if (!work.notifiedFork && this.options.store.forkedOriginStreams) {
      work.notifiedFork = true;
      const forked = await this.options.store.forkedOriginStreams(deviceId);
      for (const stream of forked) {
        if (!this.options.settledPeer(deviceId)) break;
        await this.send(deviceId, {
          kind: "replica_entries_applied",
          requestId: `fork:${crypto.randomUUID()}`,
          streamId: stream.streamId,
          originDeviceId: stream.originDeviceId,
          appliedThroughSeq: stream.headSeq,
          appliedThroughDigest: stream.headDigest,
          outcome: "rejected",
          rejection: "equivocation",
        });
      }
    }
    await this.pullNext(deviceId, work);
  }

  private async receiveOwnForkNotice(
    deviceId: string,
    { streamId, originDeviceId }: Pick<ReplicaHead, "streamId" | "originDeviceId">,
    seq: string,
    digest: string,
  ): Promise<void> {
    let work = this.work.get(deviceId);
    if (!work) {
      work = { targets: new Map(), rejected: new Map() };
      this.work.set(deviceId, work);
    }
    const target: ReplicaHead = {
      streamId,
      originDeviceId,
      headSeq: seq === "0" ? "1" : seq,
      headDigest: digest,
    };
    const key = streamKey(target);
    if (work.rejected.get(key) === target.headDigest) return;
    // Skip if we already recorded this exact fork locally.
    if (this.options.store.forkedOriginStreams) {
      const ownForks = await this.options.store.forkedOriginStreams(this.options.identity.deviceId);
      if (ownForks.some(item => streamKey(item) === key)) return;
    }
    if (work.pull) {
      work.pendingOwnForks ??= new Map();
      work.pendingOwnForks.set(key, target);
      return;
    }
    await this.pull(deviceId, work, target, 1n, 0n, true);
  }

  private async pullNext(deviceId: string, work: PeerWork): Promise<void> {
    if (work.pull) return;
    if (work.pendingOwnForks?.size) {
      for (const [key, target] of [...work.pendingOwnForks]) {
        work.pendingOwnForks.delete(key);
        if (work.rejected.get(key) === target.headDigest) continue;
        await this.pull(deviceId, work, target, 1n, 0n, true);
        return;
      }
    }
    if (work.targets.size === 0) return;
    const advertisementId = work.advertisementId;
    const local = new Map((await this.options.store.readFrontier(deviceId)).map(head => [streamKey(head), head]));
    if (this.work.get(deviceId) !== work || work.advertisementId !== advertisementId || work.pull) return;
    // This device's own log goes first: it has to meet a fork in it before the
    // peer records the same fork and stops serving the stream.
    const own = (head: ReplicaHead) => Number(writerDeviceId(head.originDeviceId) === this.options.identity.deviceId);
    for (const [key, target] of [...work.targets].sort(([, left], [, right]) => own(right) - own(left))) {
      work.targets.delete(key);
      // A retired profile's thread is never fetched; this device's store drops it anyway.
      if (isRetiredStream(target.streamId)) continue;
      const current = local.get(key);
      const localSeq = BigInt(current?.headSeq ?? "0");
      const targetSeq = BigInt(target.headSeq);
      // A peer that is only behind has nothing to send. An origin behind another
      // device's copy of its own log has lost entries, so compare its head.
      if ((localSeq > targetSeq && writerDeviceId(target.originDeviceId) !== deviceId) || current?.headDigest === target.headDigest
        || work.rejected.get(key) === target.headDigest) continue;
      await this.pull(deviceId, work, target, localSeq < targetSeq ? localSeq + 1n : targetSeq, localSeq);
      break;
    }
  }

  private async pull(deviceId: string, work: PeerWork, target: ReplicaHead, fromSeq: bigint, have: bigint, rescan = false): Promise<void> {
    const request: ReplicaEntriesRequestPayload = {
      kind: "replica_entries_request", requestId: crypto.randomUUID(),
      streamId: target.streamId, originDeviceId: target.originDeviceId, fromSeq: String(fromSeq),
      maxEntries: replicaPageEntries, maxBytes: replicaPageBytes,
    };
    work.pull = { request, target, have, rescan };
    await this.send(deviceId, request);
  }

  private async serve(deviceId: string, request: ReplicaEntriesRequestPayload): Promise<void> {
    const { kind: _kind, requestId, ...range } = request;
    const page = await this.options.store.exportMissing(deviceId, range);
    if (!matchesPage(page.entries, request, this.options.store.accountWorkspaceId, writerDeviceId(request.originDeviceId) === deviceId)
      || (page.entries.length === 0 && !page.complete)) {
      throw new Error("Replication store returned an invalid page.");
    }
    await this.send(deviceId, { kind: "replica_entries_page", requestId, ...page });
  }

  private async apply(deviceId: string, page: ReplicaEntriesPagePayload): Promise<void> {
    const work = this.work.get(deviceId);
    const pull = work?.pull;
    if (!work || !pull || pull.request.requestId !== page.requestId) return;
    if (!matchesPage(
      page.entries,
      pull.request,
      this.options.store.accountWorkspaceId,
      writerDeviceId(pull.request.originDeviceId) === this.options.identity.deviceId,
    )) return;
    if (page.entries.length === 0) {
      work.pull = undefined;
      await this.pullNext(deviceId, work);
      return;
    }
    if (pull.applying) return;
    pull.applying = true;
    let result;
    try {
      result = await this.options.store.ingestBatch(deviceId, page.entries);
    } catch (error) {
      pull.applying = false;
      throw error;
    }
    const seq = result.head?.headSeq ?? "0";
    // A lost ACK cannot suppress relay of an already durable page. A page that
    // did not move the head has nothing to relay.
    if (result.outcome !== "rejected" && BigInt(seq) > pull.have) await this.localCommitted(deviceId);
    if (result.writerRenewed) await this.localCommitted();
    if (this.work.get(deviceId) !== work || work.pull !== pull) return;
    await this.send(deviceId, {
      kind: "replica_entries_applied", requestId: page.requestId,
      streamId: pull.target.streamId, originDeviceId: pull.target.originDeviceId,
      appliedThroughSeq: seq, appliedThroughDigest: result.head?.headDigest ?? zeroDigest,
      outcome: result.outcome, ...(result.rejection ? { rejection: result.rejection } : {}),
    });
    if (this.work.get(deviceId) !== work || work.pull !== pull) return;
    const from = BigInt(pull.request.fromSeq);
    const have = BigInt(seq) > pull.have ? BigInt(seq) : pull.have;
    if (result.outcome === "rejected") {
      this.options.onRejection?.(result.rejection ?? "schema");
      // The origin signed a chain that disagrees with the stored one. Reading it
      // from the start lets the store meet the first conflicting entry, keep both
      // as evidence and stop that stream there.
      if (result.rejection === "chain_mismatch" && !pull.rescan) {
        await this.pull(deviceId, work, pull.target, 1n, have, true);
        return;
      }
      work.rejected.set(streamKey(pull.target), pull.target.headDigest);
    } else {
      await this.resumeTurns(deviceId);
      if (this.work.get(deviceId) !== work || work.pull !== pull) return;
      // A rescan passes entries already held, which leave the head where it was.
      const next = pull.rescan ? from + BigInt(page.entries.length) : BigInt(seq) + 1n;
      if (!page.complete && next > from) {
        await this.pull(deviceId, work, pull.target, next, have, pull.rescan);
        return;
      }
    }
    work.pull = undefined;
    await this.pullNext(deviceId, work);
  }

  private async send(deviceId: string, payload: ReplicationPayload | TurnReplicationPayload): Promise<void> {
    const peer = this.options.settledPeer(deviceId);
    if (!peer) throw new Error("Replication peer is unavailable.");
    const envelope = await signConversationWorkspaceEnvelope(this.options.identity, {
      targetDeviceId: deviceId,
      pairingEpoch: peer.pairingEpoch,
      // The legacy envelope field binds replication to the workspace. Only
      // run commands and registers are scoped to a particular executor epoch.
      hostEpoch: this.options.store.accountWorkspaceId,
      payload,
    });
    if (this.options.settledPeer(deviceId)?.pairingEpoch !== peer.pairingEpoch) {
      throw new Error("Replication peer is no longer admitted.");
    }
    await this.options.send(envelope);
  }
}
