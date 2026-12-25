import {
  HistoryReplication, NativeReplicationStore, nativeReplicatedTurns,
  type ConversationWorkspaceEnvelope, type DeviceSigningIdentity, type NativeReplicaInvoke,
  type ReplicatedTranscript, type ReplicationPeer,
} from "@assistant/core/conversation";

export interface MobileEnrolledHost {
  hostDeviceId: string;
  hostSigningPublicKey: JsonWebKey;
  enrollmentEpoch: string;
}

export interface SettledRouteSnapshot {
  connectedDevices: readonly { deviceId: string }[];
  applicationRouteRevision?: number;
}

export interface MobileHistoryReplicationOptions {
  invoke: NativeReplicaInvoke;
  /** The signed-in account; every device of it shares one history. */
  accountId: string;
  displayName?: string;
  identity: DeviceSigningIdentity;
  host: MobileEnrolledHost;
  /** Other computers of the account that accepted this phone's enrollment. */
  computers?: readonly MobileEnrolledHost[];
  routes(): SettledRouteSnapshot;
  send(envelope: ConversationWorkspaceEnvelope): Promise<void>;
  onRejection?(code: string): void;
}

export interface MobileHistoryReplication {
  replication: HistoryReplication;
  store: NativeReplicationStore;
  /** A computer accepted this phone's enrollment: trust its key and replicate with it directly. */
  enroll(computer: MobileEnrolledHost): Promise<void>;
  /** Re-read replicated roster keys for client-to-client relay. */
  refreshRoster(): Promise<void>;
  /** Peers whose OpenRTC route became settled since the last observation. */
  newlySettledPeers(snapshot: SettledRouteSnapshot): string[];
  spineHeads(conversationId: string): Promise<string[]>;
  transcript(conversationId: string): Promise<ReplicatedTranscript | null>;
  /** Takes messages out of the thread on every device. */
  removeMessages(conversationId: string, messageIds: readonly string[]): Promise<void>;
  subscribe(listener: () => void): () => void;
}

interface RosterRow { deviceId: string; signingPublicKey: JsonWebKey; revoked: boolean }

/**
 * A phone's replicated history. It holds the key of every computer that
 * accepted its enrollment first-hand and learns other devices from their own
 * roster entries relayed by those, over routes OpenRTC already settled. No
 * dialing, no timers.
 */
export async function createMobileHistoryReplication(
  options: MobileHistoryReplicationOptions,
): Promise<MobileHistoryReplication> {
  // Opening reads the stored computers' keys natively; opening again trusts new ones.
  const open = () => NativeReplicationStore.open(options.invoke, options.accountId, options.displayName?.trim() || "Phone");
  const store = await open();
  if (store.localDeviceId !== options.identity.deviceId) {
    throw new Error("Replicated history belongs to another device identity.");
  }
  const computerPeer = (computer: MobileEnrolledHost): ReplicationPeer => ({
    deviceId: computer.hostDeviceId,
    signingPublicKey: computer.hostSigningPublicKey,
    pairingEpoch: computer.enrollmentEpoch,
  });
  // Envelopes to an enrolled computer bind to the epoch it issued.
  const enrolled = new Map([...options.computers ?? [], options.host].map(computer => [computer.hostDeviceId, computerPeer(computer)]));
  let peers = new Map(enrolled);
  const refreshRoster = async () => {
    const roster = await options.invoke({ type: "roster" }) as RosterRow[];
    const next = new Map(enrolled);
    for (const device of roster) {
      if (device.revoked) next.delete(device.deviceId);
      if (device.revoked || device.deviceId === store.localDeviceId || next.has(device.deviceId)) continue;
      // Client-to-client envelopes bind to the shared account workspace.
      next.set(device.deviceId, {
        deviceId: device.deviceId, signingPublicKey: device.signingPublicKey, pairingEpoch: store.accountWorkspaceId,
      });
    }
    peers = next;
  };
  await refreshRoster();
  const listeners = new Set<() => void>();
  const changed = () => { for (const listener of listeners) listener(); };
  const turns = nativeReplicatedTurns(store);
  const settled = (deviceId: string) => options.routes().connectedDevices.some(device => device.deviceId === deviceId);
  const replication = new HistoryReplication({
    identity: options.identity,
    store: {
      accountWorkspaceId: store.accountWorkspaceId,
      readFrontier: peer => store.readFrontier(peer),
      exportMissing: (peer, range) => store.exportMissing(peer, range),
      hasOwnEntry: (streamId, seq, digest) => store.hasOwnEntry(streamId, seq, digest),
      forkedOriginStreams: originDeviceId => store.forkedOriginStreams(originDeviceId),
      ingestBatch: async (peer, entries) => {
        const result = await store.ingestBatch(peer, entries);
        if (result.outcome !== "rejected") {
          changed();
          // An accepted roster entry may introduce a new relay peer.
          if (entries.some(entry => entry.streamId === "account")) await refreshRoster();
        }
        return result;
      },
    },
    settledPeer: deviceId => settled(deviceId) ? peers.get(deviceId) : undefined,
    settledDeviceIds: () => options.routes().connectedDevices.map(device => device.deviceId).filter(id => peers.has(id)),
    send: options.send,
    turns: {
      ...turns,
      appendOffline: async turn => { await turns.appendOffline!(turn); changed(); },
    },
    onRejection: options.onRejection,
  });
  let observedRevision = -1;
  let observed = new Set<string>();
  return {
    replication, store, refreshRoster,
    async enroll(computer) {
      await open();
      enrolled.set(computer.hostDeviceId, computerPeer(computer));
      await refreshRoster();
      if (settled(computer.hostDeviceId) && peers.has(computer.hostDeviceId)) await replication.peerReady(computer.hostDeviceId);
    },
    newlySettledPeers(snapshot) {
      const revision = snapshot.applicationRouteRevision ?? 0;
      const current = new Set(snapshot.connectedDevices.map(device => device.deviceId).filter(id => peers.has(id)));
      const ready = revision !== observedRevision ? [...current] : [...current].filter(id => !observed.has(id));
      observedRevision = revision;
      observed = current;
      return ready;
    },
    spineHeads: conversationId => store.spineHeads(conversationId),
    transcript: conversationId => store.transcript(conversationId),
    async removeMessages(conversationId, messageIds) {
      await store.removeMessages(conversationId, messageIds);
      changed();
      void replication.localCommitted().catch(() => undefined);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}
