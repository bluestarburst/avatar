import { DEFAULT_AGENT_ID, type NativeReplicationStore } from "@assistant/core/conversation";
import type { ProfileOps } from "./profilesClient.js";

/** Hermes creates these itself; a template for one of them is never created or removed here. */
export const HERMES_BUILT_IN_PROFILE_IDS: readonly string[] = ["default", "assistant-companion"];

/**
 * Apply templates to the Hermes profiles this device owns. A device creates a
 * profile for each template assigned here (or to any computer), and changes or removes only
 * profiles it created or migrated. A profile that already existed under the same
 * ID, including a built-in one, is left untouched.
 *
 * This runs at startup, before peers have synced, so it only reads templates.
 * Writing one back could override a newer edit or revive a tombstone.
 */
export async function materializeProfileTemplates(
  store: Pick<NativeReplicationStore, "profileTemplates" | "materializedProfileIds" | "markProfileMaterialized" | "forgetProfileMaterialized" | "localDeviceId">,
  ops: Pick<ProfileOps, "read" | "create" | "update" | "remove" | "avatarCharacters">,
  localProfileIds: readonly string[],
): Promise<void> {
  const existing = new Set(localProfileIds);
  const owned = new Set(await store.materializedProfileIds());
  const failures: string[] = [];
  for (const row of await store.profileTemplates()) {
    const id = row.kind === "profile_template_removed" ? row.templateId : row.template.templateId;
    try {
      if (!existing.has(id) && owned.has(id)) {
        // Hermes no longer has a profile this device owned (removed by hand): stop claiming it.
        await store.forgetProfileMaterialized(id);
        owned.delete(id);
      }
      if (row.kind === "profile_template_removed") {
        if (!owned.has(id)) continue;
        const profile = await ops.read(id);
        if (!profile.protected) {
          await ops.remove(id, profile.revision);
          await store.forgetProfileMaterialized(id);
          owned.delete(id);
        }
        continue;
      }
      const template = row.template;
      // A pinned template remains visible everywhere, but its Hermes profile is
      // provisioned only by the chosen computer. Moving it never deletes a
      // previously materialized Hermes profile and its session history.
      const assignedHere = (ids: readonly string[]) => ids.length === 0 || ids.includes(store.localDeviceId);
      if (!assignedHere(template.spawnDeviceIds)) continue;
      if (!existing.has(id)) {
        // Built-in profiles come from Hermes; they cannot be created here.
        if (HERMES_BUILT_IN_PROFILE_IDS.includes(id)) continue;
        // A refused create grants no ownership, so it cannot claim a collision.
        await ops.create(id, template.displayName, template.startingTemplate ?? "general", async () => {
          await store.markProfileMaterialized(id);
          owned.add(id);
        });
      }
      if (!owned.has(id)) continue;
      const profile = await ops.read(id);
      // Avatar's character is never taken from SOUL.md: its saved profile owns it,
      // and while that is empty it is the app's character for this computer's Avatar mode.
      let starting = profile.instructions;
      if (id === DEFAULT_AGENT_ID && template.startingTemplate && !template.instructions) {
        const characters = await ops.avatarCharacters();
        starting = characters[characters.mode].instructions;
      }
      // An empty field of a starting template takes the starting text.
      const next = {
        displayName: template.displayName,
        description: template.startingTemplate ? template.description || profile.description : template.description,
        instructions: template.startingTemplate ? template.instructions || starting : template.instructions,
      };
      if (profile.displayName !== next.displayName || profile.description !== next.description || profile.instructions !== next.instructions) {
        await ops.update(id, profile.revision, next);
      }
    } catch (error) {
      failures.push(`${id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (failures.length) throw new Error(`Some profile templates could not be materialized. ${failures.join("; ")}`);
}
