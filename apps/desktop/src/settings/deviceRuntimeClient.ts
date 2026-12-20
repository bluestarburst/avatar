import type { HermesModelsCommand, HermesModelsResult } from "@assistant/adapters/browser";
import type {
  DeviceRuntimeDownloadProgress, DeviceRuntimeMutation, DeviceRuntimeRemoveModelResult,
  DeviceRuntimeRetrySetupResult, DeviceRuntimeSetupModelResult, DeviceRuntimeSnapshot,
} from "@assistant/core/browser";
import type { NativeReplicationStore } from "@assistant/core/conversation";
import type { RemoteHarnessHostController } from "../remoteHarnessHostController.js";
import type { DeviceRuntimeHost } from "./deviceRuntimeHost.js";

export type DeviceRuntimesMutateInput = DeviceRuntimeMutation;
export type DeviceRuntimeClientEvent =
  | { kind: "snapshot"; snapshot: DeviceRuntimeSnapshot }
  | { kind: "download"; progress: DeviceRuntimeDownloadProgress };

export interface DeviceRuntimeClient {
  deviceId: string;
  local: boolean;
  online: boolean;
  readSnapshot(): Promise<DeviceRuntimeSnapshot | null>;
  subscribe(listener: (event: DeviceRuntimeClientEvent) => void): () => void;
  mutate(patch: DeviceRuntimesMutateInput): Promise<DeviceRuntimeSnapshot>;
  setupModel(model: string): Promise<DeviceRuntimeSetupModelResult>;
  removeModel(model: string): Promise<DeviceRuntimeRemoveModelResult>;
  retrySetup(): Promise<DeviceRuntimeRetrySetupResult>;
  updateManaged(): Promise<{ message: string; snapshot?: DeviceRuntimeSnapshot }>;
  manageModels(command: HermesModelsCommand): Promise<HermesModelsResult>;
}

export function createLocalDeviceRuntimeClient(deviceId: string, host: DeviceRuntimeHost): DeviceRuntimeClient {
  return {
    deviceId, local: true, online: true,
    readSnapshot: host.read,
    subscribe: host.subscribe,
    mutate: host.mutate,
    setupModel: host.setupModel,
    removeModel: host.removeModel,
    retrySetup: host.retrySetup,
    updateManaged: host.updateManaged,
    manageModels: host.manageModels,
  };
}

export function createRemoteDeviceRuntimeClient(options: {
  deviceId: string;
  online: boolean;
  controller(): RemoteHarnessHostController | undefined;
  replica?: Pick<NativeReplicationStore, "deviceRuntimeStates">;
  subscribeReplica?(listener: () => void): () => void;
}): DeviceRuntimeClient {
  const { deviceId, online } = options;
  const controller = () => {
    const value = online && options.controller();
    if (!value) throw new Error("The selected device is unavailable.");
    return value;
  };
  const readSaved = async () => (await options.replica?.deviceRuntimeStates())
    ?.find(row => row.deviceId === deviceId)?.snapshot ?? null;
  return {
    deviceId, local: false, online,
    async readSnapshot() {
      if (!online) return readSaved();
      try { return await controller().readDeviceRuntimes(deviceId); }
      catch (error) {
        const saved = await readSaved();
        if (saved) return saved;
        throw error;
      }
    },
    subscribe(listener) {
      if (online) return options.controller()?.subscribeDeviceRuntimes(deviceId, event => {
        if (event.event === "device.runtimes.changed") listener({ kind: "snapshot", snapshot: event.payload });
        else listener({ kind: "download", progress: event.payload });
      }) ?? (() => undefined);
      let active = true;
      let revision = 0;
      const stop = options.subscribeReplica?.(() => {
        const observed = ++revision;
        void readSaved().then(snapshot => {
          if (active && snapshot && observed === revision) listener({ kind: "snapshot", snapshot });
        }).catch(() => undefined);
      });
      return () => { active = false; stop?.(); };
    },
    async mutate(patch) { return controller().mutateDeviceRuntimes(deviceId, patch); },
    async setupModel(model) { return controller().setupDeviceModel(deviceId, model); },
    async removeModel(model) { return controller().removeDeviceModel(deviceId, model); },
    async retrySetup() { return controller().retryDeviceSetup(deviceId); },
    async updateManaged() { return controller().updateDeviceManagedRuntimes(deviceId); },
    async manageModels(command) { return controller().manageDeviceModels(deviceId, command); },
  };
}
