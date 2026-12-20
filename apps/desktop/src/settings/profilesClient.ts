import { harnessEditableProfileSchema, type HarnessEditableProfile, type HarnessModelStatus, type HarnessProfilePatch } from "@assistant/core/harness-fleet";
import type { HermesManagementAdapter, HermesModelsCommand, HermesModelsResult } from "@assistant/adapters/browser";
import {
  ProfileConflictError,
  type CreateProfileInput,
  type ProfileChanges,
  type ProfileDetail,
  type ProfileSummary,
} from "@assistant/ui";
import { DEFAULT_AGENT_ID, type ProfileTemplate } from "@assistant/core/conversation";
import type { AvatarCharacters } from "./avatarCharacter.js";
import { queueProfileWrite } from "./profileWriteQueue.js";

/** The profile operations one host supports. A host is either this computer (native owner) or a paired desktop (harness RPC). */
export interface ProfileOps {
  read(profileId: string): Promise<HarnessEditableProfile>;
  /** The app's own Avatar characters. Only the native owner reports them. */
  avatarCharacters(): Promise<AvatarCharacters>;
  update(profileId: string, expectedRevision: string, patch: HarnessProfilePatch): Promise<HarnessEditableProfile>;
  remove(profileId: string, expectedRevision: string): Promise<void>;
  /** `created` runs once the profile exists, before any follow-up write that may still fail. Only the native owner reports it. */
  create(profileId: string, displayName: string, template: "general" | "research" | "coding" | "vision", created?: () => Promise<void>): Promise<void>;
  modelStatus?(profileId: string): Promise<HarnessModelStatus>;
  configureModel(profileId: string, provider: string, model: string, expectedRevision: string): Promise<void>;
}

/** Stable, host-safe profile id: a readable slug plus a random suffix so names never collide. */
export function newProfileId(displayName: string, random: () => string = () => crypto.randomUUID().slice(0, 6)): string {
  const slug = displayName.toLowerCase().normalize("NFKD").replace(/\p{M}/gu, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "profile";
  return `${slug}-${random()}`;
}

/** Configure Hermes before it opens the next turn: the profile's reasoning effort and Avatar's reply length.
 * "Show thinking" is display-only and stays in the app. */
export async function applyProfilePreferences(
  owner: { manageModels?(command: HermesModelsCommand): Promise<HermesModelsResult> },
  template: ProfileTemplate,
): Promise<void> {
  const { templateId: profileId, avatarReplyLength } = template;
  const payload = { operation: "profile_preferences" as const, profileId, ...(avatarReplyLength ? { avatarReplyLength } : {}) };
  await queueProfileWrite(async () => {
    const check = await owner.manageModels?.({ ...payload, apply: false });
    if (check?.status !== "ok") throw new Error(check?.reason ?? "Hermes could not read the profile preferences.");
    if (!check.changed) return;
    const result = await owner.manageModels?.({ ...payload, apply: true });
    if (result?.status !== "ok") throw new Error(result?.reason ?? "Hermes is busy or could not apply the profile preferences.");
  });
}

/** This computer: the same native owner the old settings used, now behind the shared panel's callbacks. */
export function createNativeProfileOps(
  owner: { manageModels?(command: HermesModelsCommand): Promise<HermesModelsResult> },
  management: Pick<HermesManagementAdapter, "modelStatus" | "configureModel">,
): ProfileOps {
  const command = async (value: HermesModelsCommand): Promise<HermesModelsResult> => {
    if (!owner.manageModels) throw new Error("Profile management is unavailable on this computer.");
    const result = await owner.manageModels(value);
    if (result.status !== "ok") throw new Error(result.reason ?? "Hermes could not complete this profile operation. Try again when it is ready.");
    return result;
  };
  const read = async (profileId: string, expectedRevision?: string) => {
    const profile = harnessEditableProfileSchema.parse((await command({ operation: "profile_read", profileId })).profile);
    if (profile.profileId !== profileId) throw new Error("Unexpected Hermes profile readback.");
    if (expectedRevision !== undefined && profile.revision !== expectedRevision) throw new ProfileConflictError();
    return profile;
  };
  // The native owner rejects stale writes itself; a failure on a profile that
  // moved on is reported as a conflict so the panel reloads the latest copy.
  const guarded = async <T>(profileId: string, expectedRevision: string, write: () => Promise<T>): Promise<T> => {
    try { return await write(); }
    catch (error) {
      await read(profileId, expectedRevision);
      throw error;
    }
  };
  return {
    read: profileId => read(profileId),
    avatarCharacters: async () => {
      const characters = (await command({ operation: "profile_read", profileId: DEFAULT_AGENT_ID })).avatarCharacters;
      if (!characters) throw new Error("Hermes did not report the Avatar characters.");
      return characters;
    },
    // Each write reads and checks the revision inside its queue turn, after any
    // earlier write has finished.
    update: (profileId, expectedRevision, patch) => queueProfileWrite(async () => {
      const profile = await read(profileId, expectedRevision);
      return guarded(profileId, expectedRevision, async () => harnessEditableProfileSchema.parse((await command({
        operation: "profile_save", profileId,
        displayName: patch.displayName ?? profile.displayName,
        description: patch.description ?? profile.description,
        instructions: patch.instructions ?? profile.instructions,
        expectedRevision,
      })).profile));
    }),
    remove: (profileId, expectedRevision) => queueProfileWrite(async () => {
      const profile = await read(profileId, expectedRevision);
      if (profile.protected) throw new Error("This Hermes profile is protected.");
      await guarded(profileId, expectedRevision, () => command({ operation: "profile_delete", profileId, confirmation: profileId, expectedRevision }));
    }),
    create: (profileId, displayName, template, onCreated) => queueProfileWrite(async () => {
      const result = await command({ operation: "profile_create", profileId, template });
      await onCreated?.();
      const created = harnessEditableProfileSchema.parse(result.profile);
      if (created.displayName !== displayName) {
        await command({ operation: "profile_save", profileId, displayName, description: created.description, instructions: created.instructions, expectedRevision: created.revision });
      }
    }),
    modelStatus: profileId => management.modelStatus(profileId),
    configureModel: (profileId, provider, model, expectedRevision) => queueProfileWrite(async () => {
      await read(profileId, expectedRevision);
      await guarded(profileId, expectedRevision, () => management.configureModel(profileId, provider, model, expectedRevision));
    }),
  };
}

