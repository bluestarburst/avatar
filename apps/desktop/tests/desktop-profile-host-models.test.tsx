// @vitest-environment happy-dom
import { NativeReplicationStore } from "@assistant/core/conversation";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { DesktopProfilesSettings } from "../src/settings/DesktopProfilesSettings.js";

afterEach(cleanup);

it("moves a profile onto an enrolled desktop", async () => {
  let template = {
    templateId: "assistant-companion", displayName: "Assistant", description: "", instructions: "",
    spawnDeviceIds: [] as string[], modelConfigId: "default", protected: true, startingTemplate: null,
  };
  const store = await NativeReplicationStore.open(async request => {
    switch (request.type) {
      case "initialize": return { accountWorkspaceId: "aw-1", localDeviceId: "mac", writerId: "mac", authoringBlocked: false };
      case "roster": return [
        { deviceId: "pc", displayName: "Windows-Host", platform: "windows", revoked: false, forked: false },
        { deviceId: "old", displayName: "Revoked desktop", platform: "windows", revoked: true, forked: false },
      ];
      case "profile_templates": return [{ kind: "profile_template_put", template }];
      case "model_configs": return [{ kind: "model_config_put", configId: "default", name: "Default", entries: [{ kind: "local", deviceId: "pc", engine: "ollama", model: "qwen3.5:4b" }] }];
      case "author":
        if (request.event.kind !== "profile_template_put") throw new Error("Unexpected replica event");
        template = { ...template, spawnDeviceIds: request.event.template.spawnDeviceIds, modelConfigId: request.event.template.modelConfigId };
        return { entry: {}, outcome: { outcome: "applied", head: null } };
      default: throw new Error(`Unexpected request ${request.type}`);
    }
  }, "account", "MacBook");
  const localOps = vi.fn().mockRejectedValue(new Error("No models on the MacBook"));
  const revision = `sha256:${"a".repeat(64)}`;
  const configureModel = vi.fn(async () => undefined);
  const remoteModelOps = vi.fn(async () => ({
    read: async () => ({
      profileId: "assistant-companion", displayName: "Assistant", description: "", instructions: "",
      revision, protected: true, model: "gemma4:e4b",
    }),
    modelStatus: async () => ({
      supported: true, provider: "ollama", availableModels: ["gemma4:e4b", "qwen3.5:4b"],
      profileRevision: revision, selection: { connectionId: "ollama", model: "gemma4:e4b" },
      connections: [{ id: "ollama", name: "Ollama", models: ["gemma4:e4b", "qwen3.5:4b"], allowsExactModel: false }],
    }),
    configureModel,
  }));
  render(<DesktopProfilesSettings ready harnesses={{}}
    devices={[{ id: "pc", name: "Windows-Host", harnessHost: false }]} localDeviceId="mac"
    localOps={localOps} remoteModelOps={remoteModelOps} replica={store}
    subscribeReplica={() => () => undefined} replicaChanged={async () => undefined} />);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: /Assistant, Any computer/ }));
  const host = await screen.findByRole("switch", { name: "Windows-Host" });
  await waitFor(() => expect(host).toHaveProperty("disabled", false));
  expect(screen.queryByRole("switch", { name: /Revoked desktop/ })).toBeNull();
  await user.click(host);
  await user.click(screen.getByRole("button", { name: "Save changes" }));
  await waitFor(() => expect(template.spawnDeviceIds).toEqual(["pc"]));
  expect(configureModel).not.toHaveBeenCalled();
  expect(screen.queryByRole("button", { name: /^Model$/ })).toBeNull();
});

it("protects only the built-in Conversation profile from deletion and omits Open chat", async () => {
  const templates = [
    { templateId: "assistant-companion", displayName: "Conversation", description: "", instructions: "", spawnDeviceIds: [] as string[], modelConfigId: "default", protected: true, startingTemplate: null },
    { templateId: "default", displayName: "General", description: "", instructions: "", spawnDeviceIds: [] as string[], modelConfigId: "default", protected: true, startingTemplate: null },
  ];
  const removed: string[] = [];
  const store = await NativeReplicationStore.open(async request => {
    switch (request.type) {
      case "initialize": return { accountWorkspaceId: "aw-1", localDeviceId: "mac", writerId: "mac", authoringBlocked: false };
      case "roster": return [];
      case "profile_templates":
        return templates.filter(template => !removed.includes(template.templateId)).map(template => ({ kind: "profile_template_put" as const, template }));
      case "model_configs": return [{ kind: "model_config_put", configId: "default", name: "Default", entries: [] }];
      case "author":
        if (request.event.kind === "profile_template_removed") removed.push(request.event.templateId);
        return { entry: {}, outcome: { outcome: "applied", head: null } };
      default: throw new Error(`Unexpected request ${request.type}`);
    }
  }, "account", "MacBook");
  render(<DesktopProfilesSettings ready harnesses={{}} devices={[]} localDeviceId="mac"
    localOps={vi.fn()} remoteModelOps={vi.fn()} replica={store}
    subscribeReplica={() => () => undefined} replicaChanged={async () => undefined} />);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: /Conversation,/ }));
  expect(screen.queryByRole("button", { name: "Delete profile" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Open chat" })).toBeNull();
  await user.click(screen.getByRole("button", { name: "Back to profiles" }));
  await user.click(await screen.findByRole("button", { name: /General,/ }));
  expect(screen.queryByRole("button", { name: "Open chat" })).toBeNull();
  await user.click(await screen.findByRole("button", { name: "Delete profile" }));
  await user.click(screen.getByRole("button", { name: "Delete" }));
  await waitFor(() => expect(removed).toEqual(["default"]));
});
