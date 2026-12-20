import { describe, expect, it, vi } from "vitest";
import {
  ASSISTANT_CONVERSATION_WORKSPACE_PROTOCOL_VERSION,
  HarnessRpcClient,
  createDeviceEnrollmentResult,
  createDeviceSigningIdentity,
  createHarnessId,
  deviceRuntimeSnapshotSchema,
  harnessResultEnvelopeSchema,
  verifyDeviceEnrollmentRequest,
  type ConversationDeviceEnrollmentRequest,
  type HarnessCommandEnvelope,
} from "@assistant/core/browser";
import { createDeviceRuntimePublisher, RemoteHarnessHostController } from "../src/remoteHarnessHostController.js";
import runtimeSnapshot from "../../../packages/core/tests/fixtures/device-runtime-snapshot.json";

describe("RemoteHarnessHostController", () => {
  it("enrolls over the protected conversation route and routes fleet and runtime RPCs and events", async () => {
    const source = await createDeviceSigningIdentity("desktop-source");
    const target = await createDeviceSigningIdentity("desktop-target");
    const targetHarnessId = createHarnessId(target.deviceId, "default");
    const snapshot = deviceRuntimeSnapshotSchema.parse({ ...runtimeSnapshot, deviceId: target.deviceId });
    let enrollmentRequest!: ConversationDeviceEnrollmentRequest;
    const harnessCommands: HarnessCommandEnvelope[] = [];
    let controller!: RemoteHarnessHostController;
    const rpc = new HarnessRpcClient({
      send: async (message) => {
        harnessCommands.push(message);
        const command = message.command;
        const runtimeResults: Record<string, unknown> = {
          "device.runtimes.read": snapshot,
          "device.runtimes.mutate": { ...snapshot, keepModelReady: true },
          "device.runtimes.setupModel": { model: "qwen", started: true },
          "device.runtimes.removeModel": { removed: ["qwen"], snapshot },
          "device.runtimes.retrySetup": { started: true },
          "device.runtimes.updateManaged": { message: "Updated", snapshot },
          "device.runtimes.manageModels": { status: "ok" },
        };
        queueMicrotask(() => controller.receiveHarnessMessage(harnessResultEnvelopeSchema.parse({
          protocolVersion: 1,
          type: "result",
          messageId: "fleet-result",
          commandId: message.command.commandId,
          senderDeviceId: target.deviceId,
          targetDeviceId: source.deviceId,
          harnessId: targetHarnessId,
          authorityEpoch: "target-authority",
          issuedAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          action: command.action,
          status: "completed",
          payload: runtimeResults[command.action] ?? (command.action === "device.settings" ? {
            engines: [], installedModels: ["test-model"],
            hardware: { ramBytes: null, vramBytes: null, gpu: null },
            voiceModel: command.voiceModel ?? "omnivoice",
          } : [{
            harnessId: targetHarnessId,
            hostDeviceId: target.deviceId,
            profileId: "default",
            displayName: "Target Hermes",
            status: "ready",
            features: ["jobs", "local_model"],
            hermesVersion: "0.19.0",
            authorityEpoch: "target-authority",
            revision: 1,
            updatedAt: new Date().toISOString(),
          }]),
        })));
      },
    });
    controller = new RemoteHarnessHostController({
      identity: source,
      rpc,
      transport: {
        waitForConversationTarget: async (deviceId) => {
          expect(deviceId).toBe(target.deviceId);
        },
        sendConversationDeviceEnrollmentRequest: async (message) => {
          enrollmentRequest = message;
          const request = await verifyDeviceEnrollmentRequest(message.request, {
            expectedSenderDeviceId: source.deviceId,
            expectedTargetDeviceId: target.deviceId,
          });
          const result = await createDeviceEnrollmentResult(target, {
            requestId: request.requestId,
            targetDeviceId: source.deviceId,
            accepted: true,
            message: "accepted",
            enrollmentEpoch: "enrollment-1",
            hostEpoch: "host-epoch-1",
            harnessAuthorityEpoch: "target-authority",
            workspaceProtocolVersions: [ASSISTANT_CONVERSATION_WORKSPACE_PROTOCOL_VERSION],
          });
          queueMicrotask(() => controller.receiveConversationResult({
            senderDeviceId: target.deviceId,
            targetDeviceId: source.deviceId,
            result,
          }));
        },
        sendHarnessMessage: async () => undefined,
      },
    });

    const read = controller.deviceSettings(target.deviceId);
    await expect(Promise.all([read, controller.deviceSettings(target.deviceId)])).resolves.toEqual([
      expect.objectContaining({ installedModels: ["test-model"] }),
      expect.objectContaining({ installedModels: ["test-model"] }),
    ]);
    expect(harnessCommands.map(message => message.command.action)).toEqual(["device.settings"]);

    await expect(controller.deviceSettings(target.deviceId, "pocket")).resolves.toMatchObject({ voiceModel: "pocket" });
    expect(harnessCommands.at(-1)?.command).toMatchObject({ action: "device.settings", voiceModel: "pocket" });

    const harnesses = await controller.discover(target.deviceId);
    expect(enrollmentRequest).toMatchObject({
      senderDeviceId: source.deviceId,
      targetDeviceId: target.deviceId,
    });
    expect(harnessCommands.at(-1)).toMatchObject({
      senderDeviceId: source.deviceId,
      targetDeviceId: target.deviceId,
      harnessId: targetHarnessId,
      authorityEpoch: "target-authority",
      command: { action: "fleet.list" },
    });
    expect(harnesses).toHaveLength(1);
    await expect(controller.routeForHarness(
      target.deviceId,
      targetHarnessId,
      "stale-authority",
    )).rejects.toThrow("authority changed");

    const runtimeCalls = harnessCommands.length;
    await expect(controller.readDeviceRuntimes(target.deviceId)).resolves.toEqual(snapshot);
    await expect(controller.mutateDeviceRuntimes(target.deviceId, { keepModelReady: true })).resolves.toMatchObject({ keepModelReady: true });
    await expect(controller.setupDeviceModel(target.deviceId, "qwen")).resolves.toEqual({ started: true, model: "qwen" });
    await expect(controller.removeDeviceModel(target.deviceId, "qwen")).resolves.toEqual({ removed: ["qwen"], snapshot });
    await expect(controller.retryDeviceSetup(target.deviceId)).resolves.toEqual({ started: true });
    await expect(controller.updateDeviceManagedRuntimes(target.deviceId)).resolves.toEqual({ message: "Updated", snapshot });
    await expect(controller.manageDeviceModels(target.deviceId, { operation: "refresh" })).resolves.toEqual({ status: "ok" });
    const commands = harnessCommands.slice(runtimeCalls);
    expect(commands.map(({ command }) => command)).toMatchObject([
      { action: "device.runtimes.read" },
      { action: "device.runtimes.mutate", keepModelReady: true },
      { action: "device.runtimes.setupModel", model: "qwen" },
      { action: "device.runtimes.removeModel", model: "qwen" },
      { action: "device.runtimes.retrySetup" },
      { action: "device.runtimes.updateManaged" },
      { action: "device.runtimes.manageModels", command: { operation: "refresh" } },
    ]);
    const update = commands[5]!;
    expect(Date.parse(update.expiresAt) - Date.parse(update.issuedAt)).toBe(180_000);

    const listener = vi.fn();
    const unsubscribe = controller.subscribeDeviceRuntimes(target.deviceId, listener);
    let sequence = 0;
    const publish = createDeviceRuntimePublisher(target.deviceId, "target-authority", async fields => {
      const event = {
        ...fields, protocolVersion: 1, type: "event", eventId: `runtime-event-${++sequence}`,
        messageId: `runtime-message-${sequence}`, sequence, cursor: String(sequence),
        senderDeviceId: target.deviceId, targetDeviceId: source.deviceId,
        issuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString(),
      } as const;
      expect(controller.receiveHarnessMessage({ ...event, authorityEpoch: "stale" })).toBe(false);
      expect(controller.receiveHarnessMessage(event)).toBe(true);
    });
    const progress = { kind: "model", phase: "downloading", status: "pulling", completed: 4, total: 10, updatedAt: snapshot.updatedAt } as const;
    await publish({ event: "device.download.progress", payload: progress });
    await publish({ event: "device.runtimes.changed", payload: { ...snapshot, activeDownload: progress } });
    expect(listener.mock.calls).toEqual([
      [{ event: "device.download.progress", payload: progress }],
      [{ event: "device.runtimes.changed", payload: { ...snapshot, activeDownload: progress } }],
    ]);
    unsubscribe();
    await publish({ event: "device.runtimes.changed", payload: snapshot });
    expect(listener).toHaveBeenCalledTimes(2);
    controller.close();
  });
});
