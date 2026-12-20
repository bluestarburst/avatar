import type { PairingIdentity } from "../deviceIdentity.js";
import { threadStreamId, writerDeviceId, type ReplicaEntryRef, type TurnProposeResultPayload } from "../replicatedHistoryContract.js";
import { canonicalJson } from "../workspaceProtocol.js";
import type { TurnReplicationPayload } from "./replicationPayload.js";

export type SequencedTurnProposal = Extract<TurnReplicationPayload, { kind: "turn_propose" }>;
export type SequencedTurnBody = Omit<SequencedTurnProposal["turn"], "authorSignature">;

const encoder = new TextEncoder();

export async function signTurnProposal(identity: PairingIdentity, body: SequencedTurnBody): Promise<SequencedTurnProposal> {
  if (body.authorDeviceId !== identity.deviceId || body.authoredHlc.deviceId !== identity.deviceId) {
    throw new Error("A turn must be signed by its author.");
  }
  const key = await crypto.subtle.importKey("jwk", identity.privateKey, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const signature = new Uint8Array(await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" }, key, encoder.encode(canonicalJson(body)),
  ));
  const authorSignature = btoa(String.fromCharCode(...signature)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
  return {
    kind: "turn_propose", turnId: body.nodeId, conversationId: body.conversationId,
    expectedHeads: body.parents, turn: { ...body, authorSignature },
  };
}

export async function verifyTurnProposal(proposal: SequencedTurnProposal, author: string, publicKey: JsonWebKey): Promise<boolean> {
  const { authorSignature, ...body } = proposal.turn;
  if (proposal.turnId !== body.nodeId || proposal.conversationId !== body.conversationId
    || author !== body.authorDeviceId || author !== body.authoredHlc.deviceId
    || !sameHeads(proposal.expectedHeads, body.parents)) return false;
  const key = await crypto.subtle.importKey("jwk", publicKey, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  const signature = Uint8Array.from(atob(authorSignature.replaceAll("-", "+").replaceAll("_", "/")), value => value.charCodeAt(0));
  return crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, signature, encoder.encode(canonicalJson(body)));
}

function sameHeads(left: readonly string[], right: readonly string[]): boolean {
  const expected = new Set(right);
  return left.length === right.length && left.every(id => expected.has(id));
}

export interface SequencedTurnIntent {
  proposal: SequencedTurnProposal;
  /** Incremented only when a stale reply causes a new signed proposal. */
  rebases: number;
  waitingForHeads?: string[];
  rejected?: Extract<TurnProposeResultPayload, { kind: "turn_rejected" }>["code"];
}

/** Mutations are fenced against the exact proposal, including its signature. */
export interface SequencedTurnOutbox {
  read(turnId: string): Promise<SequencedTurnIntent | undefined>;
  replace(previous: SequencedTurnIntent | undefined, next: SequencedTurnIntent): Promise<boolean>;
  accept(previous: SequencedTurnIntent, entry: ReplicaEntryRef): Promise<void>;
  hasSpineNodes(conversationId: string, nodeIds: readonly string[]): Promise<boolean>;
}

export class SequencedTurnDelivery {
  constructor(
    private readonly identity: PairingIdentity,
    private readonly outbox: SequencedTurnOutbox,
    private readonly send: (peerId: string, proposal: SequencedTurnProposal) => Promise<void>,
  ) {}

  async propose(turn: SequencedTurnBody): Promise<void> {
    const intent = { proposal: await signTurnProposal(this.identity, turn), rebases: 0 };
    if (await this.outbox.replace(undefined, intent)) await this.send(turn.executorDeviceId, intent.proposal);
  }

  async receive(peerId: string, result: TurnProposeResultPayload): Promise<void> {
    const intent = await this.outbox.read(result.turnId);
    if (!intent || intent.proposal.turn.executorDeviceId !== peerId) return;
    if (result.kind === "turn_accepted"
      && writerDeviceId(result.entry.originDeviceId) === peerId
      && result.entry.streamId === threadStreamId(intent.proposal.conversationId)) {
      await this.outbox.accept(intent, result.entry);
    }
    if (result.kind === "turn_rejected") {
      await this.outbox.replace(intent, { ...intent, rejected: result.code });
    }
    if (!intent.rejected && result.kind === "turn_stale_heads" && intent.rebases < 3) {
      const next = { ...intent, waitingForHeads: result.currentHeads };
      if (await this.outbox.replace(intent, next)) await this.resume(result.turnId);
    }
  }

  /** Called after replicated parents become durable or a route becomes ready. */
  async resume(turnId: string): Promise<void> {
    const intent = await this.outbox.read(turnId);
    if (!intent || intent.rejected) return;
    if (!intent.waitingForHeads) {
      await this.send(intent.proposal.turn.executorDeviceId, intent.proposal);
      return;
    }
    const { turn } = intent.proposal;
    if (!await this.outbox.hasSpineNodes(turn.conversationId, intent.waitingForHeads)) return;
    const { authorSignature: _signature, ...body } = turn;
    const proposal = await signTurnProposal(this.identity, { ...body, parents: intent.waitingForHeads });
    if (await this.outbox.replace(intent, { proposal, rebases: intent.rebases + 1 })) {
      await this.send(turn.executorDeviceId, proposal);
    }
  }
}
