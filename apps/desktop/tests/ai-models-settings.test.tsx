// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { HarnessAdapter, HermesModelsCommand, HermesModelsResult } from "@assistant/adapters/browser";
import type { AssistantTeamConfiguration } from "@assistant/core/harness-fleet";
import { AiModelsSettings } from "../src/components/AiModelsSettings.js";
import { useSharedCloudProviders } from "../src/settings/sharedCloudProviders.js";
import { createDeviceSigningIdentity, openCloudProviderSecret } from "@assistant/core/conversation";
const native = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: native.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => undefined) }));
afterEach(() => { cleanup(); native.invoke.mockReset(); });

it("saves one Claude key from the provider sign-in form, sealed for every device", async () => {
  const writer = await createDeviceSigningIdentity("device-a");
  const reader = await createDeviceSigningIdentity("device-b");
  const records: Array<{ kind: string; providerId: string; label: string; sealed: unknown }> = [];
  const replica = {
    accountDevices: async () => [
      { deviceId: writer.deviceId, displayName: "A", platform: "macos", revoked: false, signingPublicKey: writer.publicKey },
      { deviceId: reader.deviceId, displayName: "B", platform: "windows", revoked: false, signingPublicKey: reader.publicKey },
    ],
    cloudProviders: async () => records,
    putCloudProvider: async (provider: { providerId: string; label: string; sealed: unknown }) => { records.push({ kind: "cloud_provider_put", ...provider }); },
    removeCloudProvider: async () => undefined,
  };
  const manage = vi.fn(async (_command: HermesModelsCommand): Promise<HermesModelsResult> => ({ status: "ok", capability: { version: 1, management: true, taskDispatch: true }, connections: [
    { id: "anthropic", provider: "anthropic", name: "Claude", authentication: "api_key", configured: false, health: "not_configured", models: [] },
  ] }));
  const harness = { manageModels: manage } as unknown as HarnessAdapter;
  function Shared() {
    const sharedKeys = useSharedCloudProviders({
      replica: replica as never, subscribeReplica: () => () => undefined, replicaChanged: async () => undefined,
      deviceId: writer.deviceId, enabled: true, loadIdentity: async () => writer,
      materialize: async (providerId, secret) => { await manage({ operation: "connect", connectionId: providerId, ...secret }); },
      disconnect: async () => undefined,
    });
    return <AiModelsSettings harness={harness} sharedKeys={sharedKeys} />;
  }
  render(<Shared />);
  const user = userEvent.setup();
  const key = "sk-test-provider-key-unique";
  await user.type(await screen.findByLabelText("API key"), key);
  await screen.findByText(/encrypted for each of your signed-in devices/);
  await user.click(screen.getByRole("button", { name: "Save connection" }));
  expect((await screen.findAllByText(/Connected on every signed-in device/)).length).toBeGreaterThan(0);
  expect(manage).toHaveBeenCalledWith({ operation: "connect", connectionId: "anthropic", apiKey: key });
  expect(JSON.stringify(records)).not.toContain(key);
  expect(records[0]?.label).toBe("Claude");
  expect(await openCloudProviderSecret(records[0]!.sealed as never, reader.deviceId, reader.privateKey)).toEqual({ apiKey: key });
});

it("starts and cancels Nous sign-in through Hermes on the model accounts card", async () => {
  const ref = { version: 1 as const, provider: "nous", connectionId: "nous", model: "fixture-model" };
  const configuration: AssistantTeamConfiguration = { version: 2, feature: "hermes_bot_team_v1", enabled: false,
    assignments: { conversation: ref, planning: ref, workers: ref, vision: ref }, goalMaxTurns: 20, fallbacks: {}, automaticRemoteFallback: false };
  const manage = vi.fn(async (command: HermesModelsCommand): Promise<HermesModelsResult> => command.operation === "oauth_start"
    ? { status: "ok", sessionId: "fixture-session", verificationUrl: "https://portal.nousresearch.com/fixture", userCode: "QA-CODE" }
    : { status: "ok", configuration, capability: { version: 1, management: true, taskDispatch: true }, connections: [
      { id: "nous", provider: "nous", name: "Nous Portal", authentication: "oauth", configured: false, health: "not_configured", models: [] },
    ] });
  render(<AiModelsSettings harness={{ manageModels: manage } as unknown as HarnessAdapter} />);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Sign in with Nous Portal" }));
  expect(manage).toHaveBeenLastCalledWith({ operation: "oauth_start", connectionId: "nous" });
  expect(screen.queryByText("Model assignments")).toBeNull();
  expect((await screen.findByRole("link", { name: "Open provider sign-in" })).getAttribute("href")).toBe("https://portal.nousresearch.com/fixture");
  expect(screen.getByRole("button", { name: "Copy code" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Open sign-in" })).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  expect((await screen.findAllByText("Sign-in cancelled.")).length).toBeGreaterThan(0);
  expect(manage).toHaveBeenLastCalledWith({ operation: "oauth_cancel", connectionId: "nous", sessionId: "fixture-session" });
});

it("keeps model settings usable and offers Nous re-sign-in when the assigned provider is expired", async () => {
  const ref = { version: 1 as const, provider: "nous", connectionId: "nous", model: "fixture-model" };
  const local = { version: 1 as const, provider: "ollama", connectionId: "ollama", model: "qwen3.5:0.8b" };
  const configuration: AssistantTeamConfiguration = { version: 2, feature: "hermes_bot_team_v1", enabled: false,
    assignments: { conversation: ref, planning: ref, workers: ref, vision: ref }, goalMaxTurns: 20, fallbacks: {}, automaticRemoteFallback: false };
  const manage = vi.fn(async (command: HermesModelsCommand): Promise<HermesModelsResult> => {
    if (command.operation === "oauth_start") {
      return { status: "ok", sessionId: "expired-session", verificationUrl: "https://portal.nousresearch.com/recover", userCode: "RE-AUTH" };
    }
    return {
      status: "ok", configuration, reason: "Nous Portal sign-in expired — Sign in again", nextAction: "Sign in again", connectionId: "nous",
      capability: { version: 1, management: true, taskDispatch: true },
      providerRecovery: [{ purpose: "conversation", connectionId: "nous", provider: "nous", name: "Nous Portal", health: "expired",
        reason: "Nous Portal sign-in expired — Sign in again", nextAction: "Sign in again" }],
      connections: [
        { id: "ollama", provider: "ollama", name: "Ollama", authentication: "local", configured: true, health: "signed_in", models: [local.model] },
        { id: "nous", provider: "nous", name: "Nous Portal", authentication: "oauth", configured: false, health: "expired", models: ["fixture-model"],
          reason: "Nous Portal sign-in expired — Sign in again", nextAction: "Sign in again" },
      ],
    };
  });
  render(<AiModelsSettings harness={{ manageModels: manage } as unknown as HarnessAdapter} />);
  expect((await screen.findByRole("alert")).textContent).toContain("Nous Portal sign-in expired — Sign in again");
  const signIn = screen.getAllByRole("button", { name: "Sign in to Nous Portal" });
  expect(signIn.length).toBeGreaterThan(0);
  await userEvent.setup().click(signIn[0]!);
  expect(manage).toHaveBeenCalledWith({ operation: "oauth_start", connectionId: "nous" });
  expect(await screen.findByRole("link", { name: "Open provider sign-in" })).toBeTruthy();
  // Model choice lives on each profile; recovery points there instead of offering a second picker.
  expect(screen.getByRole("alert").textContent).toContain("Profiles");
  expect(screen.queryByRole("combobox", { name: /Teto model/ })).toBeNull();
});

it("lists every runtime on this computer under one Local tab with readable names", async () => {
  const initialRef = { version: 1 as const, provider: "ollama", connectionId: "ollama", model: "qwen3.5:0.8b" };
  let configuration: AssistantTeamConfiguration = {
    version: 2, feature: "hermes_bot_team_v1", enabled: false,
    assignments: { conversation: initialRef, planning: initialRef, workers: initialRef, vision: initialRef },
    goalMaxTurns: 20, fallbacks: {}, automaticRemoteFallback: false,
  };
  const manage = vi.fn(async (command: HermesModelsCommand): Promise<HermesModelsResult> => {
    if (command.operation === "validate") return { status: "ok", validated: command.model };
    if (command.operation === "configure") configuration = command.configuration;
    return {
      status: "ok",
      configuration,
      capability: { version: 1, management: true, taskDispatch: true },
      connections: [
        { id: "llamacpp", provider: "llamacpp", name: "Hermes built-in", authentication: "local", configured: true, health: "signed_in", models: ["qwen3.5-4b-q8"] },
        { id: "ollama", provider: "ollama", name: "Ollama", authentication: "local", configured: true, health: "configured", models: ["qwen3.5:0.8b"] },
      ],
    };
  });
  render(<AiModelsSettings harness={{ manageModels: manage } as unknown as HarnessAdapter} />);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("tab", { name: "Local" }));
  expect(screen.queryByRole("tab", { name: "Ollama" })).toBeNull();
  expect(screen.queryByRole("tab", { name: /llama\.cpp/ })).toBeNull();
  expect(within(await screen.findByRole("list", { name: "Ollama models" })).getByText("Qwen 3.5 0.8B")).toBeTruthy();
  expect(within(screen.getByRole("list", { name: "Hermes built-in models" })).getByText("Qwen 3.5 4B (Q8)")).toBeTruthy();
  // Accounts never assign models or pull Ollama weights.
  expect(screen.queryByRole("combobox", { name: /Teto model/ })).toBeNull();
  expect(manage.mock.calls.map(([command]) => command.operation)).not.toContain("configure");
  expect(native.invoke).not.toHaveBeenCalled();
});
