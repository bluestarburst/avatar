// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { HermesConnection, HermesModelsCommand, HermesModelsResult } from "@assistant/adapters/browser";
import { createDeviceSigningIdentity, openCloudProviderSecret, type ModelConfig } from "@assistant/core/conversation";
import { OnlineProviders } from "../src/settings/OnlineProviders.js";
import { ProviderPages } from "../src/settings/ProviderPages.js";
import { useSharedCloudProviders } from "../src/settings/sharedCloudProviders.js";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
afterEach(cleanup);

const service = (id: string, name: string, over: Partial<HermesConnection> = {}): HermesConnection => ({
  id, provider: id, name, authentication: "api_key", configured: false, health: "not_configured", models: [], ...over,
});
const on = { configured: true, health: "signed_in" as const };

function modelStore(first?: Partial<ModelConfig>) {
  let config = first && { configId: "default", name: "Default", entries: [], ...first } as ModelConfig;
  return {
    current: () => config,
    modelConfigs: async () => config ? [{ kind: "model_config_put" as const, ...config }] : [],
    putModelConfig: vi.fn(async (next: ModelConfig) => { config = next; }),
  };
}
const open = async (name: string) => userEvent.setup().click(await screen.findByRole("button", { name: new RegExp(`^${name}`) }));
const page = (name: string) => within(screen.getByRole("group", { name: `${name} settings` }));

it("shows one card per online service, with a plain page behind it and the technical parts under Advanced", async () => {
  const manage = vi.fn(async (_command: HermesModelsCommand): Promise<HermesModelsResult> => ({ status: "ok", connections: [
    service("ollama", "Ollama", { authentication: "local", ...on }),
    service("cloudflare", "Cloudflare Workers AI"),
    service("anthropic", "Anthropic", { ...on, models: ["claude-a", "claude-b"] }),
    service("mistral", "Mistral", { ...on, authentication: "native", models: ["mistral-large"] }),
  ] }));
  const user = userEvent.setup();
  render(<ProviderPages><OnlineProviders manageModels={manage} /></ProviderPages>);
  await screen.findByRole("button", { name: /^Anthropic.*Connected$/ });
  expect(screen.getAllByRole("button").map(button => button.textContent)).toEqual([
    expect.stringMatching(/Anthropic/), expect.stringMatching(/Cloudflare/), expect.stringMatching(/Mistral/),
  ]);

  await open("Cloudflare");
  expect(screen.queryByRole("button", { name: /^Anthropic/ })).toBeNull();
  expect(page("Cloudflare Workers AI").getByRole("link", { name: /Get a key/ }).getAttribute("href")).toContain("dash.cloudflare.com");
  expect(page("Cloudflare Workers AI").queryByLabelText("Gateway ID (optional)")?.closest("[hidden]")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Advanced" }));
  await user.type(screen.getByLabelText("Gateway ID (optional)"), "gw");
  await user.type(screen.getByLabelText("API key"), "key");
  await user.type(screen.getByLabelText("Cloudflare account ID"), "abc");
  await user.click(screen.getByRole("button", { name: "Connect" }));
  expect(manage).toHaveBeenCalledWith({ operation: "connect", connectionId: "cloudflare", apiKey: "key", accountId: "abc", gatewayId: "gw", gatewayToken: undefined });

  await user.click(screen.getByRole("button", { name: "All providers" }));
  expect(document.activeElement).toBe(screen.getByRole("button", { name: /^Cloudflare/ }));
  await open("Mistral");
  // Hermes owns a connection made there.
  expect(page("Mistral").queryByRole("button", { name: "Disconnect" })).toBeNull();
});

it("seals one key for every signed-in device and never shows it again", async () => {
  const writer = await createDeviceSigningIdentity("device-a");
  const reader = await createDeviceSigningIdentity("device-b");
  const records: Array<{ kind: string; providerId: string; label: string; sealed: unknown }> = [];
  const replica = {
    accountDevices: async () => [writer, reader].map(device => ({
      deviceId: device.deviceId, displayName: device.deviceId, platform: "windows", revoked: false, signingPublicKey: device.publicKey,
    })),
    cloudProviders: async () => records,
    putCloudProvider: async (provider: { providerId: string; label: string; sealed: unknown }) => { records.push({ kind: "cloud_provider_put", ...provider }); },
    removeCloudProvider: async () => undefined,
  };
  const manage = vi.fn(async (_command: HermesModelsCommand): Promise<HermesModelsResult> => ({ status: "ok", connections: [service("anthropic", "Anthropic")] }));
  function Shared() {
    const sharedKeys = useSharedCloudProviders({
      replica: replica as never, subscribeReplica: () => () => undefined, replicaChanged: async () => undefined,
      deviceId: writer.deviceId, enabled: true, loadIdentity: async () => writer,
      materialize: async (providerId, secret) => { await manage({ operation: "connect", connectionId: providerId, ...secret }); },
      disconnect: async () => undefined,
    });
    return <ProviderPages><OnlineProviders manageModels={manage} sharedKeys={sharedKeys} /></ProviderPages>;
  }
  render(<Shared />);
  const user = userEvent.setup();
  const key = "sk-test-provider-key-unique";
  await open("Anthropic");
  await screen.findByText(/Encrypted for each of your signed-in devices/);
  await user.type(screen.getByLabelText("API key"), key);
  await user.click(screen.getByRole("button", { name: "Connect" }));
  expect(await screen.findByText("Connected on every signed-in device.")).toBeTruthy();
  expect((screen.getByLabelText("API key") as HTMLInputElement).value).toBe("");
  expect(JSON.stringify(records)).not.toContain(key);
  expect(await openCloudProviderSecret(records[0]!.sealed as never, reader.deviceId, reader.privateKey)).toEqual({ apiKey: key });
});

it("signs in with a code, and leads back to an expired sign-in from the grid", async () => {
  const manage = vi.fn(async (command: HermesModelsCommand): Promise<HermesModelsResult> => command.operation === "oauth_start"
    ? { status: "ok", sessionId: "session", verificationUrl: "https://portal.nousresearch.com/fixture", userCode: "QA-CODE" }
    : { status: "ok",
      providerRecovery: [{ purpose: "conversation", connectionId: "nous", provider: "nous", name: "Nous Portal", health: "expired",
        reason: "Nous Portal sign-in expired — Sign in again", nextAction: "Sign in again" }],
      connections: [service("nous", "Nous Portal", { authentication: "oauth", health: "expired" })] });
  render(<ProviderPages><OnlineProviders manageModels={manage} /></ProviderPages>);
  const user = userEvent.setup();
  expect((await screen.findByRole("alert")).textContent).toContain("sign-in expired");
  await user.click(screen.getByRole("button", { name: "Fix it" }));
  await user.click(screen.getByRole("button", { name: "Sign in to Nous Portal" }));
  expect((await screen.findByRole("link", { name: "Open the sign-in page" })).getAttribute("href")).toBe("https://portal.nousresearch.com/fixture");
  expect(screen.getByText("QA-CODE")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  expect(await screen.findByText("Sign-in cancelled.")).toBeTruthy();
  expect(manage).toHaveBeenCalledWith({ operation: "oauth_cancel", connectionId: "nous", sessionId: "session" });
});

it("lets chats use a service first, as a backup or not at all, and forgets it on disconnect", async () => {
  const local = { kind: "local" as const, deviceId: "pc", engine: "strata", model: "qwen" };
  const cloud = { kind: "cloud" as const, provider: "xai", model: "grok-1" };
  const dynamic = { firstTokenMs: 1500, minContextTokens: 65536, minTokensPerSecond: 20 };
  const store = modelStore({ entries: [local], dynamic });
  const manage = vi.fn(async (_command: HermesModelsCommand): Promise<HermesModelsResult> => ({ status: "ok", connections: [
    service("xai", "xAI", { ...on, models: ["grok-1", "grok-2"] })] }));
  const replicaChanged = vi.fn(async () => undefined);
  render(<ProviderPages><OnlineProviders manageModels={manage} replica={store as never} replicaChanged={replicaChanged} /></ProviderPages>);
  const user = userEvent.setup();
  const choose = async (name: string) => {
    await user.click(await screen.findByRole("combobox", { name: "Use in chats" }));
    await user.click(await screen.findByRole("option", { name }));
  };
  await open("xAI");
  // Connecting alone never sends a chat to a paid service.
  await waitFor(() => expect(screen.getByRole("combobox", { name: "Use in chats" }).textContent).toContain("Don't use it"));
  await choose("Only when this computer can't");
  await waitFor(() => expect(store.current()).toEqual({ configId: "default", name: "Default", entries: [local, cloud], dynamic }));
  await choose("Always use it first");
  // Automatic choice ranks this computer's models first, so it is off while an online service leads.
  await waitFor(() => expect(store.current()).toEqual({ configId: "default", name: "Default", entries: [cloud, local] }));
  await user.click(screen.getByRole("combobox", { name: "Model" }));
  await user.click(await screen.findByRole("option", { name: "grok-2" }));
  await waitFor(() => expect(store.current()!.entries[0]).toEqual({ ...cloud, model: "grok-2" }));
  await user.click(screen.getByRole("button", { name: "Disconnect" }));
  await screen.findByText("Disconnected.");
  expect(store.current()!.entries).toEqual([local]);
  expect(store.current()!.dynamic).toBeTruthy();
  expect(replicaChanged).toHaveBeenCalledTimes(4);
});

it("puts a newly connected service to use at once only when chats have no model", async () => {
  for (const [entries, expected] of [
    [[], [{ kind: "cloud", provider: "xai", model: "grok-1" }]],
    [[{ kind: "local", deviceId: "pc", engine: "strata", model: "qwen" }], [{ kind: "local", deviceId: "pc", engine: "strata", model: "qwen" }]],
  ] as const) {
    let connected = false;
    const store = modelStore({ entries: entries as never });
    const manage = async (command: HermesModelsCommand): Promise<HermesModelsResult> => {
      if (command.operation === "connect") connected = true;
      return { status: "ok", connections: [service("xai", "xAI", connected ? { ...on, models: ["grok-1"] } : {})] };
    };
    const view = render(<ProviderPages><OnlineProviders manageModels={manage} replica={store as never} /></ProviderPages>);
    const user = userEvent.setup();
    await open("xAI");
    await user.type(screen.getByLabelText("API key"), "key");
    await user.click(screen.getByRole("button", { name: "Connect" }));
    await screen.findByText("Connected.");
    expect(store.current()!.entries).toEqual(expected);
    view.unmount();
  }
});
