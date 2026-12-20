import type {
  ReplicaEntriesAppliedPayload, ReplicaEntriesRequestPayload, ReplicaHeadsPayload, ReplicaLogEntry,
} from "../replicatedHistoryContract.js";

export type ReplicaHead = ReplicaHeadsPayload["streams"][number];
export type ReplicaIngestResult = Pick<ReplicaEntriesAppliedPayload, "outcome" | "rejection"> & {
  /** Durable contiguous prefix after the transaction. Null means no entries accepted. */
  head: ReplicaHead | null;
  /** The page showed that this device's own log was restored or forked, and the device now writes a new one. */
  writerRenewed?: boolean;
};

/**
 * The store is the authorization and durability boundary. All operations must
 * enforce current roster and stream membership for peerDeviceId, including on
 * relayed entries. Ingest verifies origin signatures, chains, and projection
 * eligibility transactionally. Export returns an ascending contiguous prefix
 * beginning at fromSeq, plus whether that prefix exhausted the available log.
 */
export interface ReplicationStore {
  readonly accountWorkspaceId: string;
  readFrontier(peerDeviceId: string): Promise<readonly ReplicaHead[]>;
  exportMissing(
    peerDeviceId: string,
    range: Omit<ReplicaEntriesRequestPayload, "kind" | "requestId">,
  ): Promise<{ entries: ReplicaLogEntry[]; complete: boolean }>;
  ingestBatch(peerDeviceId: string, entries: readonly ReplicaLogEntry[]): Promise<ReplicaIngestResult>;
  /** Whether this device's own log holds `(streamId, seq, digest)`. */
  hasOwnEntry?(streamId: ReplicaHead["streamId"], seq: string, digest: string): Promise<boolean>;
  /** Forked logs of an unrevoked device that it has not retired, held locally as signed evidence. */
  forkedOriginStreams?(deviceId: string): Promise<readonly ReplicaHead[]>;
}
