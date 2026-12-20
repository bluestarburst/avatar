import { invoke } from "@tauri-apps/api/core";
import { DurableHarnessFleetRepository, type HarnessStoreRequest } from "@assistant/core/harness-fleet";

function isNative(): boolean { return "__TAURI_INTERNALS__" in globalThis; }

export function createDesktopHarnessFleetRepository(): DurableHarnessFleetRepository | undefined {
  if (!isNative()) return undefined;
  return new DurableHarnessFleetRepository(async (request: HarnessStoreRequest) => {
    const response = await invoke<{ payload: unknown }>("assistant_desktop_harness_store", { request });
    return response.payload;
  });
}
