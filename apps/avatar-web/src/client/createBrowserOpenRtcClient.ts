import { OpenRTC, type Options, type Client } from "openrtc";

/**
 * Hosted web controller factory. Always the published browser/WASM OpenRTC
 * client — never openrtc/native or the Tauri IPC bridge.
 */
export async function createBrowserOpenRtcClient(options: Options): Promise<Client> {
  return OpenRTC({
    ...options,
    trust: {
      ...options.trust,
      // Retained enrollment needs durable browser keys (IndexedDB via OpenRTC).
      browserPersistence: options.trust?.browserPersistence ?? "persistent",
    },
  });
}
