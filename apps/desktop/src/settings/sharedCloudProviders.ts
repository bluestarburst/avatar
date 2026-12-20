import { useEffect, useMemo, useRef, useState } from "react";
import type { DeviceSigningIdentity, NativeReplicationStore } from "@assistant/core/conversation";
import {
  devicesMissingProviderEnvelope, openCloudProviderSecret, sealCloudProviderSecret,
  type CloudProviderSecret,
} from "@assistant/core/conversation";
import { planSharedCloudProviderReconcile } from "./reconcileSharedCloudProviders.js";

export interface SharedProviderKeys {
  /** Seal the key to every enrolled device, write the `providers` stream and hand it to Hermes here. */
  save(providerId: string, label: string, secret: CloudProviderSecret): Promise<void>;
  /** Remove the key from every device. */
  remove(providerId: string): Promise<void>;
}

export interface SharedCloudProvidersOptions {
  replica?: Pick<NativeReplicationStore, "cloudProviders" | "putCloudProvider" | "removeCloudProvider" | "accountDevices">;
  subscribeReplica?(listener: () => void): () => void;
  replicaChanged(): Promise<void>;
  deviceId?: string;
  /** Hermes accepts keys only once it is ready. */
  enabled: boolean;
  loadIdentity(deviceId: string): Promise<DeviceSigningIdentity | null>;
  materialize(providerId: string, secret: CloudProviderSecret): Promise<void>;
  disconnect(providerId: string): Promise<void>;
  /**
   * Hermes API-key connection ids currently configured on this host.
   * Used to prune keys that exist only in Hermes (never authored into the
   * replica), so every desktop stays a projection of the shared list.
   */
  listConfiguredApiKeyIds?(): Promise<string[]>;
}

/**
 * One API key per provider for the account. Each device opens its sealed
 * envelope and hands the key to Hermes; a device that can open a record adds
 * envelopes for devices enrolled since. Keys are never shown again.
 */
export function useSharedCloudProviders(options: SharedCloudProvidersOptions): SharedProviderKeys | undefined {
  const { replica, subscribeReplica, deviceId, enabled } = options;
  const [identity, setIdentity] = useState<DeviceSigningIdentity | null>(null);
  const latest = useRef(options);
  latest.current = options;
  // Hermes is reconfigured only when a record changes, not on every replica tick.
  const applied = useRef(new Map<string, string>());

  useEffect(() => {
    let active = true;
    setIdentity(null);
    if (deviceId) void latest.current.loadIdentity(deviceId).then(next => { if (active) setIdentity(next); }, () => undefined);
    return () => { active = false; };
  }, [deviceId]);

  useEffect(() => {
    if (!replica || !subscribeReplica || !identity || !enabled) return;
    let active = true;
    const apply = async () => {
      const [rows, roster] = await Promise.all([replica.cloudProviders(), replica.accountDevices()]);
      const recipients = recipientsOf(roster, identity);
      for (const row of rows) {
        if (!active) return;
        if (row.kind === "cloud_provider_removed") {
          // A key removed on another device leaves Hermes here too.
          if (applied.current.delete(row.providerId)) await latest.current.disconnect(row.providerId).catch(() => undefined);
          continue;
        }
        try {
          const secret = await openCloudProviderSecret(row.sealed, identity.deviceId, identity.privateKey);
          const fingerprint = JSON.stringify(row.sealed);
          if (applied.current.get(row.providerId) !== fingerprint) {
            await latest.current.materialize(row.providerId, secret);
            applied.current.set(row.providerId, fingerprint);
          }
          if (devicesMissingProviderEnvelope(row.sealed, recipients.map(item => item.deviceId)).length) {
            await replica.putCloudProvider({ providerId: row.providerId, label: row.label, sealed: await sealCloudProviderSecret(secret, recipients) });
            await latest.current.replicaChanged();
          }
        } catch {
          // This device cannot open the record yet. A device that can will add an envelope.
        }
      }
      if (!active) return;
      // Hermes must match the replica's desired set. Keys that exist only in
      // Hermes (dashboard / CLI / agent edits) are disconnected here so they
      // cannot linger on one desktop while the account never knew about them.
      const configured = latest.current.listConfiguredApiKeyIds
        ? await latest.current.listConfiguredApiKeyIds().catch(() => [...applied.current.keys()])
        : [...applied.current.keys()];
      const plan = planSharedCloudProviderReconcile({ rows, configuredApiKeyIds: configured });
      for (const providerId of plan.disconnect) {
        if (!active) return;
        applied.current.delete(providerId);
        await latest.current.disconnect(providerId).catch(() => undefined);
      }
    };
    void apply().catch(() => undefined);
    const unsubscribe = subscribeReplica(() => { void apply().catch(() => undefined); });
    return () => { active = false; unsubscribe(); };
  }, [replica, subscribeReplica, identity, enabled]);

  return useMemo(() => !replica || !identity ? undefined : {
    async save(providerId, label, secret) {
      const sealed = await sealCloudProviderSecret(secret, recipientsOf(await replica.accountDevices(), identity));
      await replica.putCloudProvider({ providerId, label, sealed });
      await latest.current.materialize(providerId, secret);
      applied.current.set(providerId, JSON.stringify(sealed));
      await latest.current.replicaChanged();
    },
    async remove(providerId) {
      await replica.removeCloudProvider(providerId);
      applied.current.delete(providerId);
      await latest.current.disconnect(providerId);
      await latest.current.replicaChanged();
    },
  }, [replica, identity]);
}

function recipientsOf(roster: Awaited<ReturnType<NativeReplicationStore["accountDevices"]>>, identity: DeviceSigningIdentity) {
  const recipients = roster.flatMap(device => !device.revoked && device.signingPublicKey
    ? [{ deviceId: device.deviceId, publicKey: device.signingPublicKey }] : []);
  if (!recipients.some(item => item.deviceId === identity.deviceId)) recipients.push({ deviceId: identity.deviceId, publicKey: identity.publicKey });
  return recipients;
}
