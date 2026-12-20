import { describe, expect, it } from "vitest";
import {
  HarnessRpcClient,
  createHarnessId,
  type HarnessCommandEnvelope,
} from "@assistant/core/harness-fleet";
import { RemoteHermesManagementAdapter } from "../src/hermes/remoteManagementAdapter.js";

const issuedAt = "2026-08-09T12:00:00.000Z";

describe("remote Hermes migration management", () => {
  it("routes Computer Use status and configuration to the selected host profile", async () => {
    const sent: HarnessCommandEnvelope[] = [];
    const rpc = new HarnessRpcClient({
      send: async (message) => { sent.push(message); },
      now: () => new Date(issuedAt),
      id: () => `feature-${sent.length + 1}`,
    });
    const harnessId = createHarnessId("desktop-2", "default");
    const adapter = new RemoteHermesManagementAdapter({
      rpc,
      profileId: "default",
      route: { localDeviceId: "desktop-1", targetDeviceId: "desktop-2", harnessId, authorityEpoch: "authority-2" },
    });
    const feature = { feature: "computer_use", supported: true, configured: true, running: true };
    const status = adapter.featureStatus("default");
    await Promise.resolve();
    expect(sent.at(-1)).toMatchObject({
      targetDeviceId: "desktop-2", harnessId,
      command: { action: "features.status", expectedAuthorityEpoch: "authority-2" },
    });
    rpc.receive({
      protocolVersion: 1, type: "result", messageId: "feature-status-result",
      commandId: sent.at(-1)!.command.commandId,
      senderDeviceId: "desktop-2", targetDeviceId: "desktop-1", harnessId,
      authorityEpoch: "authority-2", issuedAt, expiresAt: "2026-08-09T12:05:00.000Z",
      action: "features.status", status: "completed", payload: [feature],
    });
    await expect(status).resolves.toEqual([feature]);

    const configured = adapter.configureFeature("default", "computer_use", { enabled: true });
    await Promise.resolve();
    expect(sent.at(-1)).toMatchObject({
      targetDeviceId: "desktop-2", harnessId,
      command: {
        action: "features.configure", feature: "computer_use", configuration: { enabled: true },
        expectedAuthorityEpoch: "authority-2",
      },
    });
    rpc.receive({
      protocolVersion: 1, type: "result", messageId: "feature-configure-result",
      commandId: sent.at(-1)!.command.commandId,
      senderDeviceId: "desktop-2", targetDeviceId: "desktop-1", harnessId,
      authorityEpoch: "authority-2", issuedAt, expiresAt: "2026-08-09T12:05:00.000Z",
      action: "features.configure", status: "completed", payload: feature,
    });
    await expect(configured).resolves.toEqual(feature);
    await expect(adapter.configureFeature("other", "computer_use", { enabled: true }))
      .rejects.toThrow("another profile");
    expect(sent).toHaveLength(2);
  });

  it("routes model inspection and assignment to the chosen host harness", async () => {
    const sent: HarnessCommandEnvelope[] = [];
    const rpc = new HarnessRpcClient({
      send: async (message) => { sent.push(message); },
      now: () => new Date(issuedAt),
      id: () => `message-${sent.length + 1}`,
    });
    const harnessId = createHarnessId("desktop-2", "default");
    const adapter = new RemoteHermesManagementAdapter({
      rpc,
      profileId: "default",
      route: { localDeviceId: "desktop-1", targetDeviceId: "desktop-2", harnessId, authorityEpoch: "authority-2" },
    });
    const statusPayload = {
      supported: true, provider: "ollama", selectedModel: "qwen3.5:0.8b",
      availableModels: ["qwen3.5:0.8b", "qwen3.5:2b"],
    };
    const status = adapter.modelStatus("default");
    await Promise.resolve();
    expect(sent.at(-1)).toMatchObject({
      targetDeviceId: "desktop-2", harnessId,
      command: { action: "model.status", expectedAuthorityEpoch: "authority-2" },
    });
    rpc.receive({
      protocolVersion: 1, type: "result", messageId: "result-status", commandId: sent.at(-1)!.command.commandId,
      senderDeviceId: "desktop-2", targetDeviceId: "desktop-1", harnessId, authorityEpoch: "authority-2",
      issuedAt, expiresAt: "2026-08-09T12:05:00.000Z", action: "model.status", status: "completed", payload: statusPayload,
    });
    await expect(status).resolves.toMatchObject(statusPayload);

    const profileRevision = `sha256:${"a".repeat(64)}`;
    const configured = adapter.configureModel("default", "ollama", "qwen3.5:2b", profileRevision);
    await Promise.resolve();
    expect(sent.at(-1)?.command).toMatchObject({ action: "model.configure", connectionId: "ollama", model: "qwen3.5:2b", expectedProfileRevision: profileRevision });
    rpc.receive({
      protocolVersion: 1, type: "result", messageId: "result-configure", commandId: sent.at(-1)!.command.commandId,
      senderDeviceId: "desktop-2", targetDeviceId: "desktop-1", harnessId, authorityEpoch: "authority-2",
      issuedAt, expiresAt: "2026-08-09T12:05:00.000Z", action: "model.configure", status: "completed",
      payload: { ...statusPayload, selectedModel: "qwen3.5:2b" },
    });
    await expect(configured).resolves.toMatchObject({ selectedModel: "qwen3.5:2b" });
  });

  it("maps a prepared target create to one exact disabled idempotent harness command", async () => {
    let sent!: HarnessCommandEnvelope;
    const rpc = new HarnessRpcClient({
      send: async (message) => { sent = message; },
      now: () => new Date(issuedAt),
      id: () => "message-id",
      timeoutMs: 5_000,
    });
    const harnessId = createHarnessId("desktop-2", "automation");
    const adapter = new RemoteHermesManagementAdapter({
      rpc,
      profileId: "automation",
      route: {
        localDeviceId: "desktop-1",
        targetDeviceId: "desktop-2",
        harnessId,
        authorityEpoch: "authority-2",
      },
    });
    const pending = adapter.createJob("automation", {
      name: "Moved task [move:migration-1]",
      prompt: "Run the task",
      schedule: "0 8 * * *",
      timezone: "America/Chicago",
      enabled: false,
      idempotencyKey: "job-migration:migration-1",
    });
    await Promise.resolve();
    expect(sent).toMatchObject({
      targetDeviceId: "desktop-2",
      harnessId,
      authorityEpoch: "authority-2",
      command: {
        action: "jobs.create",
        commandId: "remote-job-migration:migration-1",
        draftId: "remote-job-migration:migration-1",
        enabled: false,
      },
    });
    rpc.receive({
      protocolVersion: 1,
      type: "result",
      messageId: "result-1",
      commandId: sent.command.commandId,
      senderDeviceId: "desktop-2",
      targetDeviceId: "desktop-1",
      harnessId,
      authorityEpoch: "authority-2",
      issuedAt,
      expiresAt: "2026-08-09T12:05:00.000Z",
      action: "jobs.create",
      status: "completed",
      payload: {
        jobId: "target-job-1",
        harnessId,
        name: "Moved task [move:migration-1]",
        prompt: "Run the task",
        schedule: { kind: "cron", expression: "0 8 * * *", timezone: "America/Chicago" },
        enabled: false,
        revision: 1,
        createdAt: issuedAt,
        updatedAt: issuedAt,
      },
    });
    await expect(pending).resolves.toMatchObject({ jobId: "target-job-1", enabled: false });
  });

  it("rejects a profile mismatch before sending", async () => {
    const rpc = new HarnessRpcClient({ send: async () => undefined });
    const adapter = new RemoteHermesManagementAdapter({
      rpc,
      profileId: "automation",
      route: {
        localDeviceId: "desktop-1",
        targetDeviceId: "desktop-2",
        harnessId: createHarnessId("desktop-2", "automation"),
        authorityEpoch: "authority-2",
      },
    });
    await expect(adapter.listJobs("personal")).rejects.toThrow("another profile");
  });

  it("binds remote edits and deletes to the exact job revision", async () => {
    const sent: HarnessCommandEnvelope[] = [];
    const rpc = new HarnessRpcClient({
      send: async (message) => { sent.push(message); },
      now: () => new Date(issuedAt),
      id: () => `message-${sent.length + 1}`,
      timeoutMs: 5_000,
    });
    const harnessId = createHarnessId("desktop-2", "automation");
    const adapter = new RemoteHermesManagementAdapter({
      rpc,
      profileId: "automation",
      route: {
        localDeviceId: "desktop-1",
        targetDeviceId: "desktop-2",
        harnessId,
        authorityEpoch: "authority-2",
      },
    });
    const update = adapter.updateJob("automation", "job-1", 7, {
      name: "Updated remotely",
      schedule: "0 9 * * *",
      timezone: "America/Chicago",
    });
    await Promise.resolve();
    const updateCommand = sent.at(-1)!;
    expect(updateCommand.command).toMatchObject({
      action: "jobs.update",
      jobId: "job-1",
      expectedRevision: 7,
      patch: {
        name: "Updated remotely",
        schedule: { kind: "cron", expression: "0 9 * * *", timezone: "America/Chicago" },
      },
    });
    rpc.receive({
      protocolVersion: 1,
      type: "result",
      messageId: "result-update",
      commandId: updateCommand.command.commandId,
      senderDeviceId: "desktop-2",
      targetDeviceId: "desktop-1",
      harnessId,
      authorityEpoch: "authority-2",
      issuedAt,
      expiresAt: "2026-08-09T12:05:00.000Z",
      action: "jobs.update",
      status: "completed",
      payload: {
        jobId: "job-1",
        harnessId,
        name: "Updated remotely",
        prompt: "Run the task",
        schedule: { kind: "cron", expression: "0 9 * * *", timezone: "America/Chicago" },
        enabled: true,
        revision: 8,
        createdAt: issuedAt,
        updatedAt: issuedAt,
      },
    });
    await expect(update).resolves.toMatchObject({ jobId: "job-1", revision: 8 });

    const remove = adapter.deleteJob("automation", "job-1", 8);
    await Promise.resolve();
    const deleteCommand = sent.at(-1)!;
    expect(deleteCommand.command).toMatchObject({ action: "jobs.delete", jobId: "job-1", expectedRevision: 8 });
    rpc.receive({
      protocolVersion: 1,
      type: "result",
      messageId: "result-delete",
      commandId: deleteCommand.command.commandId,
      senderDeviceId: "desktop-2",
      targetDeviceId: "desktop-1",
      harnessId,
      authorityEpoch: "authority-2",
      issuedAt,
      expiresAt: "2026-08-09T12:05:00.000Z",
      action: "jobs.delete",
      status: "completed",
      payload: { jobId: "job-1" },
    });
    await expect(remove).resolves.toBeUndefined();
  });
});
