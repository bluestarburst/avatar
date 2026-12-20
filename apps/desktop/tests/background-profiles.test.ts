import { describe, expect, it } from "vitest";
import { backgroundPolicyProblem, type ProfileTemplate } from "@assistant/core/conversation";
import { backgroundProfileJobs } from "../src/settings/backgroundProfiles.js";
import { backgroundProfileTemplate, seedDefaultProfiles } from "../src/settings/defaultProfileTemplates.js";

function store(localDeviceId: string, existing: ProfileTemplate[] = []) {
  const imported = new Map(existing.map(template => [template.templateId, template]));
  return {
    localDeviceId,
    imported,
    profileTemplates: async () => [...imported.values()].map(template => ({ kind: "profile_template_put" as const, template })),
    importProfileTemplate: async (template: ProfileTemplate) => { imported.set(template.templateId, template); },
    materializedProfileIds: async () => ["assistant-companion"],
    markProfileMaterialized: async () => undefined,
  };
}

describe("background profiles", () => {
  it("seeds Curiosity and Personality owned by the seeding desktop, valid under the shared schema", async () => {
    const desk = store("desk-a");
    expect(await seedDefaultProfiles(desk)).toBe(true);
    for (const purpose of ["curiosity", "personality"] as const) {
      const template = desk.imported.get(purpose)!;
      expect(template.spawnDeviceIds).toEqual(["desk-a"]);
      expect(template.background).toMatchObject({ purpose, enabled: false, ownerDeviceId: "desk-a", idleSeconds: 300 });
      expect(backgroundPolicyProblem(template.templateId, template.spawnDeviceIds, template.background)).toBeNull();
      expect(template.instructions).toMatch(/never talk to the person/);
    }
    expect(desk.imported.get("curiosity")!.background!.intervalMinutes).toBe(180);
    expect(desk.imported.get("personality")!.background!.intervalMinutes).toBe(60);
  });

  it("leaves a background profile another desktop already owns", async () => {
    const theirs = backgroundProfileTemplate("curiosity", "desk-b");
    const desk = store("desk-a", [theirs]);
    await seedDefaultProfiles(desk);
    expect(desk.imported.get("curiosity")).toBe(theirs);
  });

  it("runs a job only on its enabled owner and pauses every other local copy", () => {
    const rows = (templates: ProfileTemplate[]) => templates.map(template => ({ kind: "profile_template_put" as const, template }));
    const curiosity = backgroundProfileTemplate("curiosity", "desk-a");
    curiosity.background = { ...curiosity.background!, enabled: true };
    const personality = { ...backgroundProfileTemplate("personality", "desk-a"), background: { ...backgroundProfileTemplate("personality", "desk-a").background!, enabled: false } };
    const builder = { ...curiosity, templateId: "builder", background: undefined };
    const all = rows([curiosity, personality, builder]);
    expect(backgroundProfileJobs(all, "desk-a", ["curiosity", "personality", "builder"])).toEqual([
      { profileId: "curiosity", active: true, idleSeconds: 300, intervalMinutes: 180 },
      { profileId: "personality", active: false, idleSeconds: 300, intervalMinutes: 60 },
    ]);
    // Moved to another desktop: this desktop's copy is paused, not removed.
    expect(backgroundProfileJobs(all, "desk-b", ["curiosity"])).toEqual([
      { profileId: "curiosity", active: false, idleSeconds: 300, intervalMinutes: 180 },
    ]);
    // No Hermes profile here yet: nothing to reconcile.
    expect(backgroundProfileJobs(all, "desk-a", [])).toEqual([]);
    expect(backgroundProfileJobs([{ kind: "profile_template_removed", templateId: "curiosity" }], "desk-a", ["curiosity"])).toEqual([]);
  });
});
