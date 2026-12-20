/**
 * Startup runs before any peer has synced, so nothing it writes may beat what
 * another device did meanwhile. Real signed stores over the replica harness; the
 * Hermes side is a stand-in that only keeps profile text.
 */
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_AGENT_ID } from "@assistant/core/conversation";
import { seedDefaultProfiles } from "../src/settings/defaultProfileTemplates.js";
import { materializeProfileTemplates } from "../src/settings/materializeProfileTemplates.js";
import type { ProfileOps } from "../src/settings/profilesClient.js";
import { closeReplicaFixtures, harnessAvailable, network, template, type Device } from "./support/profileReplicaNetwork.js";

afterEach(closeReplicaFixtures);

function hermes() {
  const profiles = new Map([[DEFAULT_AGENT_ID, { displayName: "Teto", description: "Hermes description", instructions: "Hermes text" }]]);
  return {
    ids: () => [...profiles.keys()],
    ops: {
      read: async (id: string) => ({ ...profiles.get(id)!, revision: "1", protected: id === DEFAULT_AGENT_ID }),
      avatarCharacters: async () => ({ mode: "assistant", assistant: { name: "Assistant", instructions: "App character" }, avatar: { name: "Teto", instructions: "Teto character" } }),
      create: async (id: string, displayName: string, _template: string, created?: () => Promise<void>) => {
        profiles.set(id, { displayName, description: "Hermes description", instructions: "Hermes text" });
        await created?.();
      },
      update: async (id: string, _revision: string, patch: object) => { Object.assign(profiles.get(id)!, patch); },
      remove: async (id: string) => { profiles.delete(id); },
    } as unknown as ProfileOps,
  };
}

async function startUp(device: Device, home: ReturnType<typeof hermes>) {
  await seedDefaultProfiles(device.store);
  await materializeProfileTemplates(device.store, home.ops, home.ids());
}

describe.skipIf(!harnessAvailable)("a stale replica that starts up and then syncs", () => {
  it("does not override a newer rename or a tombstone from another device", async () => {
    const net = await network(["desk-a", "desk-b", "desk-c"]);
    const [a, stale, fresh] = [net.device("desk-a"), net.device("desk-b"), net.device("desk-c")];
    // Both know Avatar under its old name, with wording an earlier startup used to
    // rewrite, and a deletable profile whose starting template is still unfilled.
    await a.store.putProfileTemplate({
      templateId: DEFAULT_AGENT_ID, displayName: "Conversation", description: "",
      instructions: 'use message_agent(target="hermes", message=...) to hand it to the worker.',
      protected: true, spawnDeviceIds: [], modelConfigId: "default", startingTemplate: "general",
    });
    await a.store.putProfileTemplate({
      templateId: "builder", displayName: "Builder", description: "", instructions: "",
      protected: false, spawnDeviceIds: [], modelConfigId: "default", startingTemplate: "coding",
    });
    await net.connect("desk-a", "desk-b");
    net.disconnect("desk-a", "desk-b");

    await a.store.putProfileTemplate({ ...(await template(a, DEFAULT_AGENT_ID))!, displayName: "Avatar" });
    await a.store.removeProfileTemplate("builder");

    // The stale replica holds the old copies; the fresh one holds nothing.
    const homes = [hermes(), hermes()];
    await startUp(stale, homes[0]!);
    await startUp(fresh, homes[1]!);

    await net.connect("desk-a", "desk-b");
    await net.connect("desk-a", "desk-c");
    await startUp(stale, homes[0]!);
    await startUp(fresh, homes[1]!);
    await net.commitAll();

    for (const device of [a, stale, fresh]) {
      expect(await template(device, DEFAULT_AGENT_ID)).toMatchObject({ displayName: "Avatar" });
      expect((await device.store.profileTemplates()).find(row => row.kind === "profile_template_removed"))
        .toMatchObject({ templateId: "builder" });
    }
    for (const home of homes) {
      expect((await home.ops.read(DEFAULT_AGENT_ID)).displayName).toBe("Avatar");
      expect(home.ids()).not.toContain("builder");
    }
  }, 120_000);
});
