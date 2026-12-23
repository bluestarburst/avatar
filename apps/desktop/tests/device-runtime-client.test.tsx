/** @vitest-environment happy-dom */
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import {
  ASSISTANT_CONVERSATION_WORKSPACE_PROTOCOL_VERSION, HarnessRpcClient, createDeviceEnrollmentResult,
  createDeviceSigningIdentity, createHarnessId, harnessResultEnvelopeSchema,
  verifyDeviceEnrollmentRequest, type DeviceRuntimeEventPayload, type HarnessCommand,
} from "@assistant/core/browser";
import { deviceRuntimeSnapshotSchema } from "../../../packages/core/src/harness-fleet/protocol.js";
import { createConnectedDeviceRuntimePublisher, RemoteHarnessHostController } from "../src/remoteHarnessHostController.js";
import { createLocalDeviceRuntimeClient, createRemoteDeviceRuntimeClient, type DeviceRuntimeClient } from "../src/settings/deviceRuntimeClient.js";
import type { DeviceRuntimeHost } from "../src/settings/deviceRuntimeHost.js";
import { ProviderPages } from "../src/settings/ProviderPages.js";
import { ProvidersSettings } from "../src/settings/ProvidersSettings.js";
import { ThisComputerSettings } from "../src/settings/ThisComputerSettings.js";
import { openProvider } from "./providerPagesHarness.js";
import fixture from "../../../packages/core/tests/fixtures/device-runtime-snapshot.json";

const model = "hf.co/ggml-org/Inkling-2-Mini-GGUF:IQ4_NL";
const existing = { ownership: "existing", executable: fixture.installations[0]!.candidates[0]!.executable } as const;
const snapshot = deviceRuntimeSnapshotSchema.parse({
  ...fixture,
  inferenceHostingEnabled: false,
  hardware: { ...fixture.hardware, ramBytes: 64 * 1024 ** 3, gpu: "NVIDIA" },
  ollama: { ...fixture.ollama, systemMemoryGb: 64 },
  installations: fixture.installations.map(item => ({ ...item, candidates: [item.selected, ...item.candidates] })),
});

const stops: Array<() => void> = [];
afterEach(() => { cleanup(); stops.splice(0).forEach(stop => stop()); });

async function remote() {
  const local = await createDeviceSigningIdentity("desktop-controller");
  const host = await createDeviceSigningIdentity(snapshot.deviceId);
  const epoch = "host-authority";
  let controller: RemoteHarnessHostController;
  const commands: HarnessCommand[] = [];
  const rpc = new HarnessRpcClient({
    send: async message => {
      const command = message.command;
      commands.push(command);
      const payload = command.action === "device.runtimes.setupModel" ? { started: true, model: command.model }
        : command.action === "device.runtimes.removeModel" ? {
          removed: [command.model],
          snapshot: {
            ...snapshot,
            updatedAt: new Date(Date.now() + 1_000).toISOString(),
            ollama: { ...snapshot.ollama!, models: snapshot.ollama!.models.filter(item => item !== command.model) },
          },
        }
        : command.action === "device.runtimes.manageModels" ? { status: "ok" } : snapshot;
      queueMicrotask(() => controller.receiveHarnessMessage(harnessResultEnvelopeSchema.parse({
        type: "result", protocolVersion: 1, messageId: `result-${crypto.randomUUID()}`,
        commandId: command.commandId, senderDeviceId: host.deviceId, targetDeviceId: local.deviceId,
        harnessId: createHarnessId(host.deviceId, "default"), authorityEpoch: epoch,
        issuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString(),
        action: command.action, status: "completed", payload,
      })));
    },
  });
  controller = new RemoteHarnessHostController({
    identity: local, rpc,
    transport: {
      waitForConversationTarget: async () => undefined,
      sendHarnessMessage: async () => undefined,
      async sendConversationDeviceEnrollmentRequest(message) {
        const request = await verifyDeviceEnrollmentRequest(message.request, {
          expectedSenderDeviceId: local.deviceId, expectedTargetDeviceId: host.deviceId,
        });
        const result = await createDeviceEnrollmentResult(host, {
          requestId: request.requestId, targetDeviceId: local.deviceId, accepted: true, message: "accepted",
          enrollmentEpoch: "enrollment-1", hostEpoch: "host-1", harnessAuthorityEpoch: epoch,
          workspaceProtocolVersions: [ASSISTANT_CONVERSATION_WORKSPACE_PROTOCOL_VERSION],
        });
        controller.receiveConversationResult({ senderDeviceId: host.deviceId, targetDeviceId: local.deviceId, result });
      },
    },
  });
  const send = createConnectedDeviceRuntimePublisher({
    hostDeviceId: host.deviceId, authorityEpoch: () => epoch,
    connectedDeviceIds: () => [local.deviceId], enrolledDevices: async () => [{ deviceId: local.deviceId }],
    send: async event => { expect(controller.receiveHarnessMessage(event)).toBe(true); },
  });
  stops.push(() => { controller.close(); rpc.close(); });
  return {
    client: createRemoteDeviceRuntimeClient({ deviceId: host.deviceId, online: true, controller: () => controller }),
    commands,
    publish: (event: DeviceRuntimeEventPayload) => act(async () => { await send(event); }),
  };
}

async function openOllama() {
  await openProvider("Ollama");
}
const advanced = () => within(screen.getByRole("group", { name: "Ollama advanced settings" }));

/** Both pages that read and change one computer's runtimes. */
const RuntimePages = ({ client }: { client: DeviceRuntimeClient }) => <>
  <ThisComputerSettings client={client} />
  <ProviderPages><ProvidersSettings client={client} /></ProviderPages>
</>;

async function assertRuntimeControls() {
  expect(await screen.findByText("NVIDIA")).toBeTruthy();
  await openOllama();
  expect(screen.getByRole("region", { name: "Setup status and diagnostics" })).toBeTruthy();
  for (const title of ["Installations & background service", "Hardware"]) expect(screen.getByText(title)).toBeTruthy();
  expect(screen.queryByText("Speech runtime")).toBeNull();
  for (const [role, name] of [
    ["switch", "Keep the model ready"], ["button", "Download Inkling 2 Mini"], ["button", "Set up assistant"],
    ["combobox", "Ollama installation"], ["switch", "Background service"],
    ["button", "Check for installations"], ["button", "Update managed runtimes"],
  ] as const) {
    expect(screen.getByRole(role, { name }).hasAttribute("disabled")).toBe(false);
  }
}

it("renders the same runtime sections and enabled controls for a local and a remote computer", async () => {
  const localHost = {
    read: async () => snapshot, subscribe: () => () => undefined,
    manageModels: async () => ({ status: "ok" }),
  } as DeviceRuntimeHost;
  const local = render(<RuntimePages client={createLocalDeviceRuntimeClient(snapshot.deviceId, localHost)} />);
  await assertRuntimeControls();
  local.unmount();
  const { client } = await remote();
  render(<RuntimePages client={client} />);
  await assertRuntimeControls();
});

it("routes edits to the selected host and applies broadcast settings and download progress", async () => {
  const { client, commands, publish } = await remote();
  const user = userEvent.setup();
  render(<RuntimePages client={client} />);
  await screen.findByText("NVIDIA");
  await openOllama();
  await user.click(screen.getByRole("switch", { name: "Keep the model ready" }));
  await user.click(screen.getByRole("combobox", { name: "Ollama installation" }));
  await user.click(await screen.findByRole("option", { name: /Existing installation/ }));
  const updated = {
    ...snapshot, updatedAt: new Date().toISOString(), keepModelReady: true,
    installations: snapshot.installations.map(item => ({ ...item, selected: existing })),
  };
  await publish({ event: "device.runtimes.changed", payload: updated });
  expect((screen.getByRole("switch", { name: "Keep the model ready" }) as HTMLInputElement).checked).toBe(true);
  expect(screen.getByRole("combobox", { name: "Ollama installation" }).textContent).toContain("Existing installation");

  await user.click(advanced().getByRole("button", { name: "Download Inkling 2 Mini" }));
  expect(commands.filter(command => command.action === "device.runtimes.mutate" || command.action === "device.runtimes.setupModel"))
    .toEqual([
      expect.objectContaining({ action: "device.runtimes.mutate", keepModelReady: true }),
      expect.objectContaining({ action: "device.runtimes.mutate", selectInstallation: { runtime: "ollama", selection: existing } }),
      expect.objectContaining({ action: "device.runtimes.setupModel", model }),
    ]);
  const progress = { kind: "model", model, phase: "downloading", status: "Downloading", completed: 500_000_000, total: 2_000_000_000, updatedAt: new Date().toISOString() } as const;
  await publish({ event: "device.download.progress", payload: progress });
  expect((advanced().getByRole("progressbar", { name: "Inkling 2 Mini download" }) as HTMLProgressElement).value).toBe(25);
  expect(advanced().getByText(/25%/)).toBeTruthy();
  await publish({ event: "device.download.progress", payload: { ...progress, phase: "ready" } });
  await publish({ event: "device.runtimes.changed", payload: {
    ...updated, updatedAt: new Date(Date.now() + 500).toISOString(), ollama: { ...updated.ollama!, models: [...updated.ollama!.models, model] },
  } });
  const row = advanced().getByRole("listitem", { name: "Inkling 2 Mini" });
  expect(within(row).getByText("Installed")).toBeTruthy();
  expect(within(row).getByRole("button", { name: "Remove Inkling 2 Mini" })).toBeTruthy();
  expect(within(row).queryByRole("progressbar")).toBeNull();
  await waitFor(() => expect(commands.filter(command => command.action === "device.runtimes.read").length).toBeGreaterThanOrEqual(2));

  await user.click(within(row).getByRole("button", { name: "Remove Inkling 2 Mini" }));
  expect(commands.filter(command => command.action === "device.runtimes.removeModel")).toEqual([
    expect.objectContaining({ action: "device.runtimes.removeModel", model }),
  ]);
  const available = await advanced().findByRole("button", { name: "Download Inkling 2 Mini" });
  expect(within(available.closest("li")!).getByText("Available")).toBeTruthy();
  expect(advanced().queryByRole("button", { name: "Remove Inkling 2 Mini" })).toBeNull();
});

it("sets a remote computer's GPU memory cap and explains it for an Ollama started outside Avatar", async () => {
  const { client, commands, publish } = await remote();
  const user = userEvent.setup();
  render(<RuntimePages client={client} />);
  await screen.findByText("NVIDIA");
  const gpu = { ...snapshot.hardware, vramBytes: 24 * 1024 ** 3, memoryKind: "dedicated" as const };
  await publish({ event: "device.runtimes.changed", payload: { ...snapshot, updatedAt: new Date().toISOString(), hardware: gpu } });
  expect(screen.getByRole("combobox", { name: "Max total GPU memory" }).textContent).toContain("75% (Default)");
  expect(screen.getByText("Up to 18.0 GB of 24.0 GB VRAM · 6.0 GB reserved for other apps")).toBeTruthy();
  // Avatar manages this Ollama, so no manual environment variable is needed.
  expect(screen.queryByText(/OLLAMA_GPU_OVERHEAD/)).toBeNull();

  await user.click(screen.getByRole("combobox", { name: "Max total GPU memory" }));
  await user.click(await screen.findByRole("option", { name: "60%" }));
  await waitFor(() => expect(commands.filter(command => command.action === "device.runtimes.mutate"))
    .toEqual([expect.objectContaining({ action: "device.runtimes.mutate", maxVramPercent: 60 })]));

  await publish({ event: "device.runtimes.changed", payload: {
    ...snapshot, updatedAt: new Date(Date.now() + 1_000).toISOString(), hardware: gpu, maxVramPercent: 60,
    installations: snapshot.installations.map(item => ({ ...item, selected: existing })),
  } });
  expect(screen.getByText("Up to 14.4 GB of 24.0 GB VRAM · 9.6 GB reserved for other apps")).toBeTruthy();
  expect(screen.getByText(/set OLLAMA_GPU_OVERHEAD=10307921511 and restart it/)).toBeTruthy();
});

it("renders signed replica state offline and disables runtime changes", async () => {
  const controller = vi.fn();
  const client = createRemoteDeviceRuntimeClient({
    deviceId: snapshot.deviceId, online: false, controller,
    replica: { deviceRuntimeStates: async () => [{ kind: "device_runtime_state", deviceId: snapshot.deviceId, snapshot }] },
  });
  render(<RuntimePages client={client} />);
  expect(await screen.findByText("NVIDIA")).toBeTruthy();
  expect(screen.getAllByText("Offline. Showing the last synced state. Changes wait until this device is online.")).toHaveLength(2);
  await openOllama();
  const toggle = screen.getByRole("switch", { name: "Keep the model ready" });
  expect((toggle as HTMLInputElement).disabled).toBe(true);
  expect(advanced().getByRole("button", { name: "Download Inkling 2 Mini" }).hasAttribute("disabled")).toBe(true);
  expect(controller).not.toHaveBeenCalled();
});
