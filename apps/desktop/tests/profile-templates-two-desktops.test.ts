import { afterEach, describe, expect, it } from "vitest";
import { saveComputerModels, seedBuiltinModelConfigs } from "../src/settings/builtinModelConfigs.js";
import { agentExecutorDeviceId, type ProfileTemplate } from "@assistant/core/conversation";
import { reconcile, network, startDesktop, hermesProfile, template, closeReplicaFixtures, harnessAvailable, hermesProfileRuntimeAvailable } from "./support/profileReplicaNetwork.js";

afterEach(closeReplicaFixtures);
it.skipIf(!harnessAvailable)("shares only specialist Qwen entries across two computers and a phone", async () => {
  const net = await network();
  await net.connect("desk-a", "desk-b");
  await net.connect("desk-a", "phone");
  await net.connect("desk-b", "phone");
  const a = net.device("desk-a").store;
  const b = net.device("desk-b").store;
  const local = (deviceId: string, model: string) => ({ kind: "local" as const, deviceId, engine: "avatar-llama", model });
  const qwen = (deviceId: string) => local(deviceId, "Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS");
  await seedBuiltinModelConfigs(a);
  await saveComputerModels(a, "desk-a", [local("desk-a", "small"), qwen("desk-a")]);
  await net.commitAll();
  expect(await seedBuiltinModelConfigs(b)).toBe(false);
  await saveComputerModels(b, "desk-b", [qwen("desk-b")]);
  await net.commitAll();
  for (const store of [a, b, net.device("phone").store]) {
    const rows = await store.modelConfigs();
    expect(rows.find(row => row.configId === "performance")).toMatchObject({
      kind: "model_config_put", entries: [qwen("desk-b"), qwen("desk-a")],
    });
  }
}, 30_000);
describe.skipIf(!harnessAvailable || !hermesProfileRuntimeAvailable)("agents as replicated templates on two desktops and a phone", () => {
  it("converges across devices, materializes a pinned profile only on its host, and deletes everywhere", async () => {
    const net = await network();
    const a = net.device("desk-a");
    const b = net.device("desk-b");
    const phone = net.device("phone");
    await startDesktop(a);
    await startDesktop(b);
    await net.connect("desk-a", "desk-b");
    await net.connect("desk-a", "phone");
    await net.connect("desk-b", "phone");

    // Each desktop publishes a template for the Hermes profiles it already has.
    // Hermes' root profile is not a teammate and gets no template.
    expect((await a.bridge!.manageModels({ operation: "profile_create", profileId: "notes-helper", template: "general" })).status).toBe("ok");
    await reconcile(a);
    await reconcile(b);
    await net.commitAll();
    expect(await template(phone, "notes-helper")).toMatchObject({ protected: false, modelConfigId: "performance" });
    expect(await template(phone, "default")).toBeUndefined();

    // 1. A template created on A reaches B and the phone while everything is online.
    await a.store.putProfileTemplate({
      templateId: "research-helper", displayName: "Research Helper", description: "", instructions: "",
      protected: false, spawnDeviceIds: [], modelConfigId: "default", startingTemplate: "research",
    });
    await net.commitAll();
    await reconcile(a);
    await reconcile(b);
    await net.commitAll();
    await reconcile(a);
    await reconcile(b);
    await net.commitAll();
    expect(await template(b, "research-helper")).toMatchObject({ displayName: "Research Helper" });
    expect(await template(phone, "research-helper")).toMatchObject({ displayName: "Research Helper" });
    // Materialized as a real Hermes profile on each desktop, with the starting template's text filled in.
    for (const desktop of [a, b]) {
      const profile = await hermesProfile(desktop, "research-helper");
      expect(profile).toMatchObject({ displayName: "Research Helper" });
      expect(profile!.description).not.toBe("");
      expect(profile!.instructions).not.toBe("");
    }

    await a.store.putProfileTemplate({
      templateId: "pinned-helper", displayName: "Pinned Helper", description: "", instructions: "",
      protected: false, spawnDeviceIds: ["desk-b"], modelConfigId: "default", startingTemplate: "general",
    });
    await net.commitAll();
    await reconcile(a);
    await reconcile(b);
    await net.commitAll();
    expect(await template(phone, "pinned-helper")).toMatchObject({ spawnDeviceIds: ["desk-b"], modelConfigId: "default" });
    expect(await a.bridge!.profileIds()).not.toContain("pinned-helper");
    expect(await hermesProfile(b, "pinned-helper")).toMatchObject({ displayName: "Pinned Helper" });

    // 2. A goes offline. B and the phone list and edit the template. A’s own draft is written
    //    before B’s edit, so B’s later HLC must win after the routes return.
    net.disconnect("desk-a", "desk-b");
    net.disconnect("desk-a", "phone");
    await a.store.putProfileTemplate({ ...(await template(a, "research-helper"))!, description: "A's offline draft" });
    await b.store.putProfileTemplate({
      ...(await template(b, "research-helper"))!, displayName: "Research Pro", instructions: "Cite every claim.",
    });
    await net.commitAll();
    expect(await template(phone, "research-helper")).toMatchObject({ displayName: "Research Pro", instructions: "Cite every claim." });
    await reconcile(b);
    expect(await hermesProfile(b, "research-helper")).toMatchObject({ displayName: "Research Pro", instructions: "Cite every claim." });
    // A is still offline: its Hermes profile has not seen the edit.
    expect(await hermesProfile(a, "research-helper")).toMatchObject({ displayName: "Research Helper" });

    // 3. Reconnect: the later edit wins on every replica, and A’s Hermes profile follows.
    await net.connect("desk-a", "desk-b");
    await net.connect("desk-a", "phone");
    await reconcile(a);
    await reconcile(b);
    await net.commitAll();
    const converged = await Promise.all([a, b, phone].map(async device => JSON.stringify(await template(device, "research-helper"))));
    expect(new Set(converged).size).toBe(1);
    expect(await template(a, "research-helper")).toMatchObject({ displayName: "Research Pro", description: expect.not.stringContaining("offline draft") });
    expect(await hermesProfile(a, "research-helper")).toMatchObject({ displayName: "Research Pro", instructions: "Cite every claim." });

    // 4. Moving the agent changes the executor of new turns, from the phone.
    const executorOf = async (turnText: string) => {
      const current = await template(phone, "research-helper");
      const executor = agentExecutorDeviceId(current!, "desk-a");
      const parents = await phone.store.spineHeads("research-helper");
      const result = await phone.replication.submitTurn({
        executorDeviceId: executor,
        turn: {
          kind: "turn", conversationId: "research-helper", nodeId: `${turnText}-node`, parents, authorDeviceId: "phone", role: "user",
          authoredHlc: { wallMs: 1_764_100_000_000 + turnText.length, counter: 0, deviceId: "phone" },
          runId: `${turnText}-run`, expectedExecutorEpoch: "desk-a-epoch", text: turnText, admission: "sequenced",
        },
      });
      await net.commitAll();
      const transcript = await phone.store.transcript("research-helper");
      const message = transcript?.items.find(item => item.kind === "message" && item.message.text === turnText);
      return { result, executor: message?.kind === "message" ? message.message.executorDeviceId : undefined };
    };
    expect((await executorOf("before the move")).executor).toBe("desk-a");

    await phone.store.putProfileTemplate({ ...(await template(phone, "research-helper"))!, spawnDeviceIds: ["desk-b"], modelConfigId: "default" });
    await net.commitAll();
    expect((await executorOf("after the move")).executor).toBe("desk-b");

    // 5. Deleting from the phone removes the agent on every replica and from every desktop's Hermes.
    await phone.store.removeProfileTemplate("research-helper");
    await net.commitAll();
    await reconcile(a);
    await reconcile(b);
    await net.commitAll();
    expect(await template(a, "research-helper")).toBeUndefined();
    expect(await template(b, "research-helper")).toBeUndefined();
    expect((await phone.store.profileTemplates()).some(row => row.kind === "profile_template_removed" && row.templateId === "research-helper")).toBe(true);
    for (const desktop of [a, b]) {
      expect(await desktop.bridge!.profileIds()).not.toContain("research-helper");
    }
    // Unremoved worker templates survive alongside deleted ones.
    expect(await a.bridge!.profileIds()).toContain("default");
  }, 600_000);
});
