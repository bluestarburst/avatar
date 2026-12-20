/**
 * Startup may import built-in templates and mark Hermes profiles it already has.
 * It must never author a profile template, because a stale replica's copy would
 * then override a newer edit or revive a tombstone. The materializer's store type
 * omits the authoring methods, and this test fails if a startup path calls one.
 */
import { describe, expect, it } from "vitest";
import type { ProfileTemplate } from "@assistant/core/conversation";
import { seedDefaultProfiles } from "../src/settings/defaultProfileTemplates.js";
import { materializeProfileTemplates } from "../src/settings/materializeProfileTemplates.js";
import type { ProfileOps } from "../src/settings/profilesClient.js";

type SeedStore = Parameters<typeof seedDefaultProfiles>[0];
type MaterializeStore = Parameters<typeof materializeProfileTemplates>[0];

function startupStore() {
  const imported = new Map<string, ProfileTemplate>();
  const calls: string[] = [];
  const store = {
    localDeviceId: "desk-a",
    profileTemplates: async () => [...imported.values()].map(template => ({ kind: "profile_template_put", template })),
    importProfileTemplate: async (template: ProfileTemplate) => {
      calls.push("importProfileTemplate");
      imported.set(template.templateId, template);
    },
    materializedProfileIds: async () => [] as string[],
    markProfileMaterialized: async () => { calls.push("markProfileMaterialized"); },
    forgetProfileMaterialized: async () => { calls.push("forgetProfileMaterialized"); },
    // Startup must never reach these. Throwing makes any such call fail the test.
    putProfileTemplate: async () => { throw new Error("startup authored a profile template"); },
    removeProfileTemplate: async () => { throw new Error("startup removed a profile template"); },
  };
  return { store, calls };
}

const hermes = {
  read: async () => ({ displayName: "Hermes", description: "", instructions: "", revision: "1", protected: false }),
  create: async () => undefined,
  update: async () => undefined,
  remove: async () => undefined,
  avatarCharacters: async () => ({
    mode: "assistant" as const,
    assistant: { name: "Assistant", instructions: "App character" },
    avatar: { name: "Teto", instructions: "Teto character" },
  }),
} as unknown as Pick<ProfileOps, "read" | "create" | "update" | "remove" | "avatarCharacters">;

describe("startup profile writes", () => {
  it("only imports built-in templates and marks profiles, never authoring one", async () => {
    const { store, calls } = startupStore();
    const changed = await seedDefaultProfiles(store as unknown as SeedStore);
    await materializeProfileTemplates(store as unknown as MaterializeStore, hermes, []);

    expect(changed).toBe(true);
    expect(calls).toContain("importProfileTemplate");
    expect(calls).not.toContain("putProfileTemplate");
    expect(calls).not.toContain("removeProfileTemplate");
  });
});
