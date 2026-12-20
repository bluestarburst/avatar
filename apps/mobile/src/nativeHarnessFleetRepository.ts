import { invoke } from "@tauri-apps/api/core";
import { DurableHarnessFleetRepository, type HarnessStoreRequest } from "@assistant/core/harness-fleet";
import { isNativeShell } from "./nativeShell.js";

export function createMobileHarnessFleetRepository(): DurableHarnessFleetRepository | undefined {
  if (!isNativeShell()) return undefined;
  return new DurableHarnessFleetRepository(async (request: HarnessStoreRequest) => {
    const response = await invoke<{ payload: unknown }>("assistant_mobile_harness_store", { request });
    return response.payload;
  });
}
