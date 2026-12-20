/**
 * Desired Hermes API-key credentials are exactly the active `providers`
 * replica projection. Local engines and OAuth stay out of this set.
 */
export type ProviderReplicaRow =
  | { kind: "cloud_provider_put"; providerId: string }
  | { kind: "cloud_provider_removed"; providerId: string };

export interface ReconcileSharedCloudProvidersInput {
  rows: readonly ProviderReplicaRow[];
  /** Curated Hermes connection ids that currently hold an API key on this host. */
  configuredApiKeyIds: readonly string[];
}

export interface ReconcileSharedCloudProvidersPlan {
  /** Active put ids from the replica (desired Hermes set). */
  desired: Set<string>;
  /** Configured API-key connections that must leave Hermes on this host. */
  disconnect: string[];
}

export function planSharedCloudProviderReconcile(
  input: ReconcileSharedCloudProvidersInput,
): ReconcileSharedCloudProvidersPlan {
  const desired = new Set<string>();
  for (const row of input.rows) {
    if (row.kind === "cloud_provider_put") desired.add(row.providerId);
  }
  const disconnect = [...new Set(input.configuredApiKeyIds)]
    .filter(id => !desired.has(id))
    .sort();
  return { desired, disconnect };
}
