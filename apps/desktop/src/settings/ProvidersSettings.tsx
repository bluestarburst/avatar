import { useMemo } from "react";
import type { NativeReplicationStore } from "@assistant/core/conversation";
import { LocalInferenceSettings } from "../components/LocalInferenceSettings.js";
import { StatusText } from "../design/index.js";
import { saveComputerModels } from "./builtinModelConfigs.js";
import type { DeviceRuntimeClient } from "./deviceRuntimeClient.js";
import { LocalEngineCards } from "./LocalEngineCards.js";
import { OnlineProviders } from "./OnlineProviders.js";
import type { SharedProviderKeys } from "./sharedCloudProviders.js";
import { useDeviceRuntime } from "./useDeviceRuntime.js";

/** Everything that can run Avatar's AI: engines on the chosen computer, then online services. Render inside `ProviderPages`. */
export function ProvidersSettings({ client, replica, replicaChanged, sharedKeys, onSaved }: {
  client: DeviceRuntimeClient;
  replica?: Pick<NativeReplicationStore, "modelConfigs" | "putModelConfig">;
  replicaChanged?(): Promise<void>;
  sharedKeys?: SharedProviderKeys;
  onSaved?(): void;
}) {
  const { snapshot, downloads, error, saveSnapshot } = useDeviceRuntime(client, onSaved);
  const harness = useMemo(() => client.online ? { manageModels: client.manageModels } : {}, [client]);
  return <>
    {!client.online ? <StatusText role="status">Offline. Showing the last synced state. Changes wait until this device is online.</StatusText> : null}
    {error ? <StatusText role="alert" tone="error">{error}</StatusText> : null}
    <LocalEngineCards client={client} runtime={snapshot} download={downloads.model} onSnapshot={saveSnapshot} onChanged={onSaved}
      onAutoSetup={async plan => {
        if (!replica) return;
        await saveComputerModels(replica, client.deviceId, plan.steps.map(step => ({
          kind: "local" as const, deviceId: client.deviceId, engine: step.engine, model: step.model,
        })));
        await replicaChanged?.();
      }}
      llamacppAdvanced={<LocalInferenceSettings mode="host" embedded harness={harness} onApplied={onSaved} />} />
    {client.online ? <OnlineProviders manageModels={client.manageModels} sharedKeys={sharedKeys}
      replica={replica} replicaChanged={replicaChanged} onSaved={onSaved} /> : null}
  </>;
}
