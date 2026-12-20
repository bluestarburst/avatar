import { DEFAULT_AGENT_ID, type NativeReplicationStore } from "@assistant/core/conversation";
import type { ProfileOps } from "./profilesClient.js";

/**
 * Hermes profiles this computer already has are not legacy: it
 * publishes a template for each one, once, and owns the profiles it publishes.
 * A template is published only when no put or tombstone for its id is known here.
 * The import is the lowest class of template register, so a tombstone
 * this device has not received yet still wins when it arrives.
 */
export async function migrateProfileTemplates(
  store: NativeReplicationStore,
  profileIds: readonly string[],
  read: ProfileOps["read"],
): Promise<void> {
  if (await store.profileMigrationComplete()) return;
  const known = new Set((await store.profileTemplates()).map(row => row.kind === "profile_template_put" ? row.template.templateId : row.templateId));
  for (const id of new Set(profileIds)) {
    // Hermes' root profile is an implementation detail, not a teammate.
    if (id === "default") continue;
    if (known.has(id)) continue;
    const profile = await read(id);
    await store.importProfileTemplate({
      templateId: id, displayName: profile.displayName, description: profile.description,
      instructions: profile.instructions, protected: id === DEFAULT_AGENT_ID,
      spawnDeviceIds: [], modelConfigId: id === DEFAULT_AGENT_ID ? "default" : "performance", startingTemplate: null,
    });
    await store.markProfileMaterialized(id);
    known.add(id);
  }
  await store.completeProfileMigration();
}
