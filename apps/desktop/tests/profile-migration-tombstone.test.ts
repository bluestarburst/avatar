/**
 * Regression: a migration import must never revive a template another device
 * deleted, whatever the delivery order.
 *
 * Desk A updates and then deletes `legacy-worker` while the route to desk B is down.
 * Desk B, which has never heard of the template, imports its own Hermes profile of
 * the same name. The routes come back in either order. Both replicas must converge
 * to the deletion, both Hermes homes must drop the profile, and a later ordinary put
 * must restore it everywhere. Real signed stores over the replica harness, and real
 * Hermes 0.23.5 homes through the desktop's own profile commands.
 */
import { afterEach, describe, expect, it } from "vitest";
import {
  closeReplicaFixtures, hermesProfile, hermesProfileRuntimeAvailable, harnessAvailable, network, reconcile, startDesktop, template,
  type Device,
} from "./support/profileReplicaNetwork.js";

afterEach(closeReplicaFixtures);

const rowsFor = async (device: Device, templateId: string) =>
  (await device.store.profileTemplates()).filter(row => (row.kind === "profile_template_put" ? row.template.templateId : row.templateId) === templateId);

describe.skipIf(!harnessAvailable || !hermesProfileRuntimeAvailable)("a migration import cannot revive a deleted template", () => {
  it.each([
    ["desk A's exchange first", ["desk-a", "desk-b"]],
    ["desk B's exchange first", ["desk-b", "desk-a"]],
  ] as const)("converges to the deletion when %s", async (_order, [first, second]) => {
    const net = await network(["desk-a", "desk-b"]);
    const a = net.device("desk-a");
    const b = net.device("desk-b");
    await startDesktop(a);
    await startDesktop(b);
    await net.connect("desk-a", "desk-b");
    net.disconnect("desk-a", "desk-b");

    // Desk B has a Hermes profile of this name that no template describes yet.
    const created = await b.bridge!.manageModels({ operation: "profile_create", profileId: "legacy-worker", template: "research" });
    expect(created.status).toBe("ok");

    // Apart from desk B, desk A publishes, edits and then deletes the template.
    await a.store.putProfileTemplate({
      templateId: "legacy-worker", displayName: "Legacy", description: "", instructions: "",
      protected: false, spawnDeviceIds: [], modelConfigId: "default", startingTemplate: null,
    });
    await reconcile(a);
    expect(await hermesProfile(a, "legacy-worker")).toMatchObject({ displayName: "Legacy" });
    await a.store.putProfileTemplate({ ...(await template(a, "legacy-worker"))!, displayName: "Legacy v2" });
    await a.store.removeProfileTemplate("legacy-worker");
    await reconcile(a);
    expect(await a.bridge!.profileIds()).not.toContain("legacy-worker");

    // Desk B imports its unaware profile, still apart from desk A.
    await reconcile(b);
    expect(await template(b, "legacy-worker")).toMatchObject({ displayName: "Research" });
    expect(await a.bridge!.profileIds()).not.toContain("legacy-worker");

    // The routes return in the given order. Both replicas must end on the deletion.
    await net.connect(first, second);
    await reconcile(a);
    await reconcile(b);
    await net.commitAll();
    const onA = await rowsFor(a, "legacy-worker");
    const onB = await rowsFor(b, "legacy-worker");
    expect(JSON.stringify(onA)).toBe(JSON.stringify(onB));
    expect(onA).toMatchObject([{ kind: "profile_template_removed", templateId: "legacy-worker" }]);
    expect(await a.bridge!.profileIds()).not.toContain("legacy-worker");
    expect(await b.bridge!.profileIds()).not.toContain("legacy-worker");

    // A later ordinary put restores the template and its Hermes profile on both desks.
    await a.store.putProfileTemplate({
      templateId: "legacy-worker", displayName: "Restored", description: "", instructions: "",
      protected: false, spawnDeviceIds: [], modelConfigId: "default", startingTemplate: null,
    });
    await net.commitAll();
    await reconcile(a);
    await reconcile(b);
    await net.commitAll();
    expect(await hermesProfile(a, "legacy-worker")).toMatchObject({ displayName: "Restored" });
    expect(await hermesProfile(b, "legacy-worker")).toMatchObject({ displayName: "Restored" });
  }, 600_000);
});
