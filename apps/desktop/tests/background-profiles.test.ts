import { describe, expect, it } from "vitest";
import { backgroundPolicyProblem, type ProfileTemplate } from "@assistant/core/conversation";
import { backgroundProfileJobs } from "../src/settings/backgroundProfiles.js";
import { backgroundExtras, backgroundProfileTemplate, seedDefaultProfiles, setBackgroundExtra } from "../src/settings/defaultProfileTemplates.js";

function store(localDeviceId: string, existing: ProfileTemplate[] = []) {
  const imported = new Map(existing.map(template => [template.templateId, template]));
  return {
    localDeviceId,
    imported,
    profileTemplates: async () => [...imported.values()].map(template => ({ kind: "profile_template_put" as const, template })),
    importProfileTemplate: async (template: ProfileTemplate) => { imported.set(template.templateId, template); },
    putProfileTemplate: async (template: ProfileTemplate) => { imported.set(template.templateId, template); },
    materializedProfileIds: async () => ["assistant-companion"],
    markProfileMaterialized: async () => undefined,
  };
}

describe("background profiles", () => {
  it("leaves Curiosity and Personality out of a new account until the person turns them on", async () => {
    const desk = store("desk-a");
    expect(await seedDefaultProfiles(desk)).toBe(true);
    expect([...desk.imported.keys()]).toEqual(["assistant-companion", "builder", "researcher", "orchestrator"]);
    await setBackgroundExtra(desk, "curiosity", false);
    expect(desk.imported.has("curiosity")).toBe(false);
    for (const purpose of ["curiosity", "personality"] as const) await setBackgroundExtra(desk, purpose, true);
    expect(backgroundExtras(desk.imported.values())).toEqual({ curiosity: "desk-a", personality: "desk-a" });
    for (const purpose of ["curiosity", "personality"] as const) {
      const template = desk.imported.get(purpose)!;
      expect(template.spawnDeviceIds).toEqual(["desk-a"]);
      expect(template.background).toMatchObject({ purpose, enabled: true, ownerDeviceId: "desk-a", idleSeconds: 300 });
      expect(backgroundPolicyProblem(template.templateId, template.spawnDeviceIds, template.background)).toBeNull();
      expect(template.instructions).toMatch(/never talk to the person/);
    }
    expect(desk.imported.get("curiosity")!.background!.intervalMinutes).toBe(180);
    expect(desk.imported.get("personality")!.background!.intervalMinutes).toBe(60);
  });

  it("gives an account from before free time the new text, only where it runs and only when nobody edited it", async () => {
    const old = { displayName: "Curiosity", description: "Explores topics on Avatar's behalf while you are away.", instructions: "You are Avatar's curiosity: the part of the companion that wanders off to learn things while the person is away. You never talk to the person directly; Avatar does. Each run, follow the assistant-curiosity skill: pick one topic, read two or three good sources, record what you learned with avatar_discovery_record, and only when it is genuinely worth sharing, write a short note Avatar can pass on. Read only. Never sign up, post, download or run code." };
    const before = { ...backgroundProfileTemplate("curiosity", "desk-a"), ...old, modelConfigId: "performance" };
    const [desk, other, edited] = [store("desk-a", [before]), store("desk-b", [before]), store("desk-a", [{ ...before, instructions: "Only birds." }])];
    for (const each of [desk, other, edited]) await seedDefaultProfiles(each);
    expect(desk.imported.get("curiosity")).toEqual({ ...backgroundProfileTemplate("curiosity", "desk-a"), modelConfigId: "performance" });
    expect(other.imported.get("curiosity")).toBe(before);
    expect(edited.imported.get("curiosity")).toMatchObject({ displayName: "Curiosity", instructions: "Only birds." });
  });

  it("leaves a background profile another desktop already owns", async () => {
    const theirs = backgroundProfileTemplate("curiosity", "desk-b");
    const desk = store("desk-a", [theirs]);
    await seedDefaultProfiles(desk);
    expect(desk.imported.get("curiosity")).toBe(theirs);
  });

  it("keeps a customized extra when it is switched off, and runs it here when it is switched on here", async () => {
    const theirs = { ...backgroundProfileTemplate("curiosity", "desk-b"), instructions: "Only birds." };
    theirs.background = { ...theirs.background!, enabled: true, intervalMinutes: 600 };
    const desk = store("desk-a", [theirs]);
    await setBackgroundExtra(desk, "curiosity", true);
    expect(desk.imported.get("curiosity")).toBe(theirs);
    await setBackgroundExtra(desk, "curiosity", false);
    expect(desk.imported.get("curiosity")).toMatchObject({ instructions: "Only birds.", background: { enabled: false, ownerDeviceId: "desk-b" } });
    await setBackgroundExtra(desk, "curiosity", true);
    expect(desk.imported.get("curiosity")).toMatchObject({ instructions: "Only birds.", spawnDeviceIds: ["desk-a"],
      background: { enabled: true, ownerDeviceId: "desk-a", intervalMinutes: 600 } });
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
